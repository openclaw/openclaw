import UIKit
import XCTest

@MainActor
final class AdaptiveLayoutUITests: XCTestCase {
    func testChatToolbarFitsCurrentWindow() throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = [
            "--openclaw-initial-destination", "chat",
            "--openclaw-screenshot-mode",
            "--openclaw-ui-test-readiness",
            "--openclaw-appearance", "light",
            "--openclaw-sidebar-visibility", "hidden",
        ]
        app.launch()
        defer { app.terminate() }
        let input = app.descendants(matching: .any)["chat-message-input"].firstMatch
        XCTAssertTrue(input.waitForExistence(timeout: 30))
        let identity = app.descendants(matching: .any)["chat-agent-identity"].firstMatch
        let actions = app.buttons["Chat actions"].firstMatch
        XCTAssertTrue(identity.waitForExistence(timeout: 5))
        XCTAssertTrue(app.windows.firstMatch.frame.contains(identity.frame))
        let showSidebar = app.buttons["RootTabs.Sidebar.Show"].firstMatch
        for control in [showSidebar, actions] {
            XCTAssertTrue(control.waitForExistence(timeout: 5))
            let geometry = XCTAttachment(string: "window=\(app.windows.firstMatch.frame) control=\(control.frame)")
            geometry.lifetime = .keepAlways
            add(geometry)
            XCTAssertTrue(control.isHittable)
            XCTAssertGreaterThanOrEqual(control.frame.width, 43.99)
            XCTAssertGreaterThanOrEqual(control.frame.height, 43.99)
            XCTAssertTrue(app.windows.firstMatch.frame.contains(control.frame))
        }
        self.capture("chat-toolbar-current-window", in: app)
        try self.assertToolbarPainted([showSidebar, actions], in: app.windows.firstMatch)
        actions.tap()
        let pin = app.buttons["Pin"].firstMatch
        XCTAssertTrue(pin.waitForExistence(timeout: 5))
        XCTAssertTrue(pin.isHittable)
        XCTAssertTrue(app.windows.firstMatch.frame.contains(pin.frame))
        input.tap()
        showSidebar.tap()
        let gatewaySettings = app.buttons["RootTabs.Sidebar.GatewaySettings"].firstMatch
        XCTAssertTrue(gatewaySettings.waitForExistence(timeout: 5))
        XCTAssertTrue(gatewaySettings.isHittable)
        gatewaySettings.tap()
        let readiness = app.descendants(matching: .any)["RootTabs.Ready"].firstMatch
        self.expectation(for: NSPredicate(format: "value == %@", "ready:gateway"), evaluatedWith: readiness)
        self.waitForExpectations(timeout: 10)
    }

    func testFoldedDuoRailSwitchesPagesAndHoldsSidebarActions() throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = [
            "--openclaw-initial-destination", "chat",
            "--openclaw-screenshot-mode",
            "--openclaw-ui-test-readiness",
            "-sidebar.pinnedPages", "sessions,cron,usage",
        ]
        app.launch()
        defer { app.terminate() }
        let input = app.descendants(matching: .any)["chat-message-input"].firstMatch
        XCTAssertTrue(input.waitForExistence(timeout: 30))
        try XCTSkipUnless(Self.isDuoSimulator && !self.hasExpandedWindow(app), "Needs a folded iPhone Duo")
        let sessions = app.buttons["RootTabs.Rail.sessions"].firstMatch
        XCTAssertTrue(sessions.waitForExistence(timeout: 5))
        let menu = app.buttons["RootTabs.Sidebar.Show"].firstMatch
        let search = app.buttons["RootTabs.Rail.search"].firstMatch
        let newChat = app.buttons["RootTabs.Rail.newChat"].firstMatch
        let chatActions = app.buttons["Chat actions"].firstMatch
        XCTAssertTrue(chatActions.isHittable)
        let sharedFrames = [menu, newChat, sessions, search].map(\.frame)

        sessions.tap()
        let filter = app.buttons["Sessions.StatusScope"].firstMatch
        XCTAssertTrue(filter.waitForExistence(timeout: 5))
        XCTAssertTrue(sessions.isSelected)
        XCTAssertEqual(
            [menu, newChat, sessions, search].map(\.frame),
            sharedFrames,
            "Only the page's own controls change between pages")
        let menuFrame = menu.frame
        let railControls = [newChat, filter, sessions, search]
        for control in railControls {
            XCTAssertTrue(control.isHittable)
            XCTAssertEqual(control.frame.midX, menuFrame.midX, accuracy: 1)
        }
        self.capture("folded-rail-sessions", in: app)

        menu.tap()
        let settings = app.buttons["RootTabs.Sidebar.Destination.settings"].firstMatch
        XCTAssertTrue(settings.waitForExistence(timeout: 5))
        XCTAssertTrue(sessions.waitForNonExistence(timeout: 5))
        menu.tap()
        XCTAssertTrue(settings.waitForNonExistence(timeout: 5))
        XCTAssertTrue(sessions.waitForExistence(timeout: 5))
        XCTAssertTrue(filter.isHittable)

        app.buttons["RootTabs.Rail.chat"].firstMatch.tap()
        XCTAssertTrue(input.waitForExistence(timeout: 5))
        XCTAssertTrue(filter.waitForNonExistence(timeout: 5))

        menu.tap()
        XCTAssertTrue(settings.waitForExistence(timeout: 5))
        XCTAssertTrue(sessions.waitForNonExistence(timeout: 5))
        XCTAssertEqual(menu.frame, menuFrame, "The menu button stays put when the sidebar opens")
        XCTAssertEqual(settings.frame.midX, menuFrame.midX, accuracy: 1)
        self.capture("folded-rail-sidebar", in: app)
        menu.tap()
        XCTAssertTrue(sessions.waitForExistence(timeout: 5))

        input.tap()
        self.capture("folded-rail-typing", in: app)
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(sessions.waitForNonExistence(timeout: 5), "Page icons make room for the keyboard")
        XCTAssertTrue(newChat.isHittable)
        XCTAssertTrue(chatActions.isHittable)

        menu.tap()
        XCTAssertTrue(settings.waitForExistence(timeout: 5))
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5), "The open sidebar is not half covered")
        settings.tap()
        let readiness = app.descendants(matching: .any)["RootTabs.Ready"].firstMatch
        self.expectation(for: NSPredicate(format: "value BEGINSWITH %@", "ready:settings"), evaluatedWith: readiness)
        self.waitForExpectations(timeout: 10)
    }

    func testFoldedDuoRailFoldsChatActionsWhileTyping() throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = [
            "--openclaw-initial-destination", "chat",
            "--openclaw-screenshot-mode",
            "--openclaw-shared-chat-fixture",
        ]
        app.launch()
        defer { app.terminate() }
        let input = app.descendants(matching: .any)["chat-message-input"].firstMatch
        XCTAssertTrue(input.waitForExistence(timeout: 30))
        try XCTSkipUnless(Self.isDuoSimulator && !self.hasExpandedWindow(app), "Needs a folded iPhone Duo")
        let share = app.buttons["Share…"].firstMatch
        let chatActions = app.buttons["Chat actions"].firstMatch
        XCTAssertTrue(share.waitForExistence(timeout: 5))
        let newChat = app.buttons["RootTabs.Rail.newChat"].firstMatch
        let shareFrame = share.frame
        XCTAssertGreaterThan(shareFrame.minY, newChat.frame.maxY)

        input.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(share.waitForNonExistence(timeout: 5), "Share moves into the chat menu")
        XCTAssertTrue(chatActions.isHittable)

        app.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.3)).press(
            forDuration: 0.05,
            thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.95)))
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5))
        XCTAssertTrue(share.waitForExistence(timeout: 5))
        let returned = NSPredicate { _, _ in share.frame == shareFrame }
        XCTAssertEqual(
            XCTWaiter.wait(for: [self.expectation(for: returned, evaluatedWith: nil)], timeout: 5),
            .completed,
            "The buttons return to their own space below New Chat")
    }

    func testFoldedDuoRailHidesPagesOnNestedDashboardScreens() throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = [
            "--openclaw-initial-destination", "activity",
            "--openclaw-ui-test-readiness",
            "-onboarding.completed", "YES",
            "-gateway.preferredStableID", "adaptive-offline",
            "-onboarding.quickSetupDismissed", "YES",
            "-sidebar.pinnedPages", "sessions,cron,usage",
        ]
        app.launch()
        defer { app.terminate() }
        let details = app.buttons["Connection details"].firstMatch
        XCTAssertTrue(details.waitForExistence(timeout: 30))
        let sessions = app.buttons["RootTabs.Rail.sessions"].firstMatch
        try XCTSkipUnless(Self.isDuoSimulator && !self.hasExpandedWindow(app), "Needs a folded iPhone Duo")
        XCTAssertTrue(sessions.waitForExistence(timeout: 5))

        details.tap()
        XCTAssertTrue(sessions.waitForNonExistence(timeout: 5), "A nested screen keeps only its Back button")

        app.buttons["BackButton"].firstMatch.tap()
        XCTAssertTrue(sessions.waitForExistence(timeout: 5))
    }

    func testFoldedDuoRailHidesPagesWhileDesktopCoversChat() throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = [
            "--openclaw-initial-destination", "chat",
            "--openclaw-screenshot-mode",
            "--openclaw-ui-test-readiness",
            "--openclaw-desktop-question-fixture",
            "-sidebar.pinnedPages", "sessions,cron,usage",
        ]
        app.launch()
        defer { app.terminate() }
        let returnToChat = app.buttons["QuestionDesktop.ReturnToChat"].firstMatch
        XCTAssertTrue(returnToChat.waitForExistence(timeout: 30))
        try XCTSkipUnless(Self.isDuoSimulator && !self.hasExpandedWindow(app), "Needs a folded iPhone Duo")
        returnToChat.tap()
        let sessions = app.buttons["RootTabs.Rail.sessions"].firstMatch
        XCTAssertTrue(sessions.waitForExistence(timeout: 5))

        app.buttons["chat-question-open-desktop"].firstMatch.tap()
        XCTAssertTrue(returnToChat.waitForExistence(timeout: 5))
        XCTAssertTrue(sessions.waitForNonExistence(timeout: 5), "A desktop over Chat keeps only Return to Chat")
        self.capture("folded-rail-desktop", in: app)

        let settings = app.buttons["RootTabs.Sidebar.Destination.settings"].firstMatch
        let edge = app.coordinate(withNormalizedOffset: CGVector(dx: 0.03, dy: 0.47))
        let middle = app.coordinate(withNormalizedOffset: CGVector(dx: 0.7, dy: 0.47))
        edge.press(forDuration: 0.05, thenDragTo: middle)
        XCTAssertFalse(settings.waitForExistence(timeout: 2), "A drag in the desktop leaves the sidebar closed")

        returnToChat.tap()
        XCTAssertTrue(sessions.waitForExistence(timeout: 5))
        edge.press(forDuration: 0.05, thenDragTo: middle)
        XCTAssertTrue(settings.waitForExistence(timeout: 5))
    }

    /// AX hit testing remains true when an ancestor mask clips native bar pixels.
    /// Use the light fixture to distinguish painted glyphs from the empty side strip.
    private func assertToolbarPainted(_ controls: [XCUIElement], in window: XCUIElement) throws {
        let bounds = CGRect(origin: .zero, size: window.frame.size)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.preferredRange = .standard
        let screenshot = window.screenshot().image
        let rendered = UIGraphicsImageRenderer(bounds: bounds, format: format).image { _ in
            screenshot.draw(in: bounds)
        }
        let image = try XCTUnwrap(rendered.cgImage)
        XCTAssertEqual(image.bitsPerPixel, 32)
        let data = try XCTUnwrap(image.dataProvider?.data)
        let pixels = try XCTUnwrap(CFDataGetBytePtr(data))
        for control in controls {
            let frame = control.frame.offsetBy(dx: -window.frame.minX, dy: -window.frame.minY)
                .intersection(bounds).integral
            var paintedPixels = 0
            for y in Int(frame.minY)..<Int(frame.maxY) {
                for x in Int(frame.minX)..<Int(frame.maxX) {
                    let offset = y * image.bytesPerRow + x * 4
                    if min(pixels[offset], pixels[offset + 1], pixels[offset + 2]) < 180 {
                        paintedPixels += 1
                    }
                }
            }
            XCTAssertGreaterThan(
                paintedPixels,
                20,
                "Toolbar control is tappable but visually clipped: \(control.label)")
        }
    }

    func testOpenDuoKeepsSettingsAndSearchInTheSideColumn() throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = [
            "--openclaw-initial-destination", "chat",
            "--openclaw-screenshot-mode",
            "--openclaw-ui-test-readiness",
            "--openclaw-appearance", "light",
        ]
        app.launch()
        defer { app.terminate() }
        let input = app.descendants(matching: .any)["chat-message-input"].firstMatch
        XCTAssertTrue(input.waitForExistence(timeout: 30))
        try XCTSkipUnless(Self.isDuoSimulator && self.hasExpandedWindow(app), "Needs an open iPhone Duo")
        let show = app.buttons["RootTabs.Sidebar.Show"].firstMatch
        let hide = app.buttons["RootTabs.Sidebar.Hide"].firstMatch
        if show.exists { show.tap() }
        XCTAssertTrue(hide.waitForExistence(timeout: 5))

        let settings = app.buttons["RootTabs.Sidebar.Destination.settings"].firstMatch
        let search = app.buttons["RootTabs.Sidebar.Search"].firstMatch
        for control in [settings, search] {
            XCTAssertTrue(control.waitForExistence(timeout: 5))
            XCTAssertTrue(control.isHittable)
            XCTAssertEqual(control.frame.midX, hide.frame.midX, accuracy: 2)
        }
        self.capture("open-rail-sidebar", in: app)

        app.buttons["chat-agent-identity"].firstMatch.tap()
        XCTAssertTrue(hide.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.buttons["RootTabs.Rail.newChat"].firstMatch.isHittable)
        self.capture("open-rail-chat-info", in: app)
        app.buttons["BackButton"].firstMatch.tap()
        XCTAssertTrue(hide.waitForExistence(timeout: 5))

        input.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(settings.waitForNonExistence(timeout: 5))
        XCTAssertTrue(search.waitForNonExistence(timeout: 5))
        XCTAssertTrue(hide.exists)
        XCTAssertTrue(app.buttons["Chat actions"].firstMatch.isHittable)
        self.capture("open-rail-typing", in: app)
    }

    func testOpenDuoPortraitSidebarHeaderSitsBesideTheClock() throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = [
            "--openclaw-initial-destination", "chat",
            "--openclaw-screenshot-mode",
            "--openclaw-appearance", "light",
            "--openclaw-sidebar-visibility", "visible",
            "-AppleLanguages", "(en)",
        ]
        app.launch()
        defer { app.terminate() }
        let gateway = app.buttons["RootTabs.Sidebar.GatewaySettings"].firstMatch
        XCTAssertTrue(gateway.waitForExistence(timeout: 30))
        let window = app.windows.firstMatch.frame
        try XCTSkipUnless(
            Self.isDuoSimulator && self.hasExpandedWindow(app) && window.width < window.height,
            "Needs an open iPhone Duo in portrait")
        self.capture("open-portrait-sidebar", in: app)
        XCTAssertLessThan(gateway.frame.maxY, 82, "The header shares the clock's row")
        XCTAssertGreaterThanOrEqual(gateway.frame.minY, 16, "The header clears the screen edge")
        XCTAssertTrue(gateway.isHittable)
    }

    func testOfflineChatAdaptsAcrossRotationAndRemembersHiddenSidebar() throws {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication()
        app.launchArguments = [
            "--openclaw-initial-destination", "chat",
            "--openclaw-appearance", "light",
            "--openclaw-ui-test-readiness",
            "-onboarding.completed", "YES",
            "-gateway.preferredStableID", "adaptive-offline",
            "-onboarding.quickSetupDismissed", "YES",
        ]
        app.launch()
        app.activate()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 8))
        defer {
            app.terminate()
            XCUIDevice.shared.orientation = .portrait
        }
        try self.requireExpandedWindow(in: app)
        try self.rotateWindow(in: app, portrait: true)
        let show = app.buttons.matching(identifier: "RootTabs.Sidebar.Show").firstMatch
        let hide = app.buttons.matching(identifier: "RootTabs.Sidebar.Hide").firstMatch
        let usesCompactPortrait = app.windows.firstMatch.frame.width < 800
        XCTAssertTrue((usesCompactPortrait ? show : hide).waitForExistence(timeout: 30))
        self.capture(
            usesCompactPortrait ? "expanded-portrait-drawer-closed" : "expanded-portrait-persistent-sidebar",
            in: app)

        try self.rotateWindow(in: app, portrait: false)
        XCTAssertTrue(hide.waitForExistence(timeout: 10))
        XCTAssertGreaterThanOrEqual(app.windows.firstMatch.frame.width, 800)
        self.capture("expanded-landscape-persistent-sidebar", in: app)
        hide.tap()
        XCTAssertTrue(show.waitForExistence(timeout: 5))
        self.capture("expanded-landscape-bounded-chat", in: app)

        try self.rotateWindow(in: app, portrait: true)
        XCTAssertTrue(show.waitForExistence(timeout: 10))
        try self.rotateWindow(in: app, portrait: false)
        XCTAssertTrue(show.waitForExistence(timeout: 10))
        XCTAssertFalse(hide.exists)
        self.capture("expanded-landscape-hidden-preference-restored", in: app)
    }

    func testPhoneOfflineChatKeepsCompactLayout() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "iPhone compact layout")
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication()
        app.launchArguments = [
            "-sidebar.pinnedPages", "sessions",
            "--openclaw-initial-destination", "chat",
            "--openclaw-appearance", "light",
            "--openclaw-ui-test-readiness",
            "-onboarding.completed", "YES",
            "-gateway.preferredStableID", "adaptive-offline",
            "-onboarding.quickSetupDismissed", "YES",
        ]
        app.launch()
        app.activate()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 8))
        defer {
            app.terminate()
            XCUIDevice.shared.orientation = .portrait
        }
        try XCTSkipUnless(
            min(app.windows.firstMatch.frame.width, app.windows.firstMatch.frame.height) < 500,
            "Requires compact phone space")
        let show = app.buttons.matching(identifier: "RootTabs.Sidebar.Show").firstMatch
        let composer = app.otherElements["chat-composer-surface"].firstMatch
        XCTAssertTrue(show.waitForExistence(timeout: 30))
        XCTAssertTrue(composer.waitForExistence(timeout: 10))
        let transcript = app.descendants(matching: .any)["chat-transcript"].firstMatch
        XCTAssertTrue(transcript.waitForExistence(timeout: 10))
        let pane = self.usablePane(in: app)
        XCTAssertEqual(composer.frame.minX, pane.minX + 8, accuracy: 1)
        XCTAssertEqual(composer.frame.maxX, pane.maxX - 8, accuracy: 1)
        self.capture("iphone-portrait-compact-chat", in: app)
        try self.rotateWindow(in: app, portrait: false, minimumWidth: 0)
        XCTAssertTrue(show.exists)
        self.capture("iphone-landscape-compact-chat", in: app)
        try self.rotateWindow(in: app, portrait: true)
        show.tap()
        let sessions = app.buttons["RootTabs.Sidebar.Destination.sessions"]
        XCTAssertTrue(sessions.waitForExistence(timeout: 5))
        sessions.tap()
        let readiness = app.descendants(matching: .any)["RootTabs.Ready"].firstMatch
        self.expectation(for: NSPredicate(format: "value == %@", "ready:sessions"), evaluatedWith: readiness)
        self.waitForExpectations(timeout: 10)
        XCTAssertTrue(show.waitForExistence(timeout: 5), "Selecting a drawer row must navigate and close it")
        let search = app.buttons["Sessions.Search"]
        XCTAssertTrue(search.isHittable)
        show.tap()
        XCTAssertTrue(sessions.waitForExistence(timeout: 5))
        // Beside a vertical bar, on either edge, the menu button stays in place and closes the drawer.
        if show.isHittable {
            show.tap()
        } else {
            // The trailing edge of the window still shows the detail beside the open phone drawer.
            app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.98, dy: 0.5)).tap()
        }
        XCTAssertTrue(show.waitForExistence(timeout: 5), "Tapping exposed detail must dismiss the drawer")
        XCTAssertTrue(search.isHittable)
    }

    /// Synthetic conversation content is used only to exercise native interaction.
    /// This test deliberately does not attach screenshots as product evidence.
    func testChatDraftAndFocusSurviveRotationAndWideSidebarToggles() throws {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication()
        app.launchArguments = [
            "--openclaw-initial-destination", "chat",
            "--openclaw-screenshot-mode",
            "--openclaw-ui-test-readiness",
            "--openclaw-appearance", "light",
        ]
        app.launch()
        app.activate()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 8))
        defer {
            app.terminate()
            XCUIDevice.shared.orientation = .portrait
        }
        try self.requireExpandedWindow(in: app)
        try self.rotateWindow(in: app, portrait: true)
        let usesCompactPortrait = app.windows.firstMatch.frame.width < 800
        let readiness = app.descendants(matching: .any)["RootTabs.Ready"].firstMatch
        XCTAssertTrue(readiness.waitForExistence(timeout: 30))
        self.expectation(for: NSPredicate(format: "value == %@", "ready:chat"), evaluatedWith: readiness)
        self.waitForExpectations(timeout: 15)

        let input = app.descendants(matching: .any)["chat-message-input"].firstMatch
        let show = app.buttons.matching(identifier: "RootTabs.Sidebar.Show").firstMatch
        let hide = app.buttons.matching(identifier: "RootTabs.Sidebar.Hide").firstMatch
        XCTAssertTrue(input.waitForExistence(timeout: 10))
        XCTAssertTrue((usesCompactPortrait ? show : hide).waitForExistence(timeout: 10))
        input.tap()
        // Application-level typing does not re-tap the field: subsequent keystrokes
        // prove that the same composer remains the keyboard's recipient. One
        // identifying key per transition avoids conflating focus with batch typing latency.
        app.typeText("draft")
        self.assertDraft("draft", in: input)

        try self.rotateWindow(in: app, portrait: false)
        XCTAssertTrue(hide.waitForExistence(timeout: 10))
        self.assertDraft("draft", in: input)
        app.typeText("1")
        self.assertDraft("draft1", in: input)

        hide.tap()
        XCTAssertTrue(show.waitForExistence(timeout: 10))
        self.assertDraft("draft1", in: input)
        let composer = app.otherElements["chat-composer-surface"].firstMatch
        XCTAssertTrue(composer.exists)
        XCTAssertGreaterThan(composer.frame.width, 700)
        XCTAssertLessThanOrEqual(composer.frame.width, 768)
        app.typeText("2")
        self.assertDraft("draft12", in: input)

        show.tap()
        XCTAssertTrue(hide.waitForExistence(timeout: 10))
        self.assertDraft("draft12", in: input)
        let keyboard = app.keyboards.firstMatch
        if keyboard.exists {
            let settings = app.buttons["RootTabs.Sidebar.Destination.settings"].firstMatch
            XCTAssertLessThanOrEqual(settings.frame.maxY, keyboard.frame.minY, "The sidebar footer clears the keyboard")
        }
        app.typeText("3")
        self.assertDraft("draft123", in: input)

        try self.rotateWindow(in: app, portrait: true)
        XCTAssertTrue((usesCompactPortrait ? show : hide).waitForExistence(timeout: 10))
        self.assertDraft("draft123", in: input)
        app.typeText("4")
        self.assertDraft("draft1234", in: input)
        XCTAssertEqual(hide.exists, !usesCompactPortrait)
    }

    func testOpenArtifactStaysLiveAcrossSidebarRotationAndClose() throws {
        let app = try self.launchArtifactFixture()
        defer {
            app.terminate()
            XCUIDevice.shared.orientation = .portrait
        }
        let expand = app.buttons["chat-widget-expand"].firstMatch
        let staged = app.buttons["chat-widget-staged"].firstMatch
        let close = app.buttons["chat-widget-close"].firstMatch
        let input = app.descendants(matching: .any)["chat-message-input"].firstMatch
        let show = app.buttons.matching(identifier: "RootTabs.Sidebar.Show").firstMatch
        self.scrollBack(to: expand, in: app)
        expand.tap()
        XCTAssertTrue(close.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Tapped 0 times"].waitForExistence(timeout: 10))
        app.buttons["Tapped 0 times"].tap()
        XCTAssertTrue(app.buttons["Tapped 1 times"].waitForExistence(timeout: 5))
        XCTAssertTrue(input.isHittable, "The chat stays usable beside the artifact")
        XCTAssertLessThan(staged.frame.height, 120, "The chat keeps a compact card, not the widget's empty frame")

        if show.exists {
            show.tap()
            XCTAssertTrue(close.waitForNonExistence(timeout: 5))
            staged.tap()
            XCTAssertTrue(app.buttons["Tapped 1 times"].waitForExistence(timeout: 5))
        }

        input.tap()
        app.typeText("draft")
        let fill = app.buttons["chat-artifact-fill"].firstMatch
        fill.tap()
        XCTAssertTrue(app.buttons["Show beside chat"].waitForExistence(timeout: 5))
        fill.tap()
        XCTAssertTrue(app.buttons["Fill the window"].waitForExistence(timeout: 5))
        XCTAssertEqual(input.value(forKey: "hasKeyboardFocus") as? Bool, false, "Filling the window ends typing")
        self.assertDraft("draft", in: input)
        input.tap()
        try self.rotateWindow(in: app, portrait: true)
        self.assertDraft("draft", in: input)
        if app.windows.firstMatch.frame.width < 800 {
            XCTAssertFalse(close.exists, "Losing the second pane mid-message keeps the chat in front")
            XCTAssertEqual(input.value(forKey: "hasKeyboardFocus") as? Bool, true, "Folding keeps you typing")
            self.scrollBack(to: staged, in: app)
            staged.tap()
        }
        XCTAssertTrue(app.buttons["Tapped 1 times"].waitForExistence(timeout: 5))

        close.tap()
        self.scrollBack(to: expand, in: app)
        expand.tap()
        XCTAssertTrue(app.buttons["Tapped 1 times"].waitForExistence(timeout: 5))
    }

    func testCodeOpensBesideTheChatAndStaysOpenInPortrait() throws {
        let app = try self.launchArtifactFixture()
        defer {
            app.terminate()
            XCUIDevice.shared.orientation = .portrait
        }
        let showAll = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label BEGINSWITH 'Show all'")).firstMatch
        self.scrollBack(to: showAll, in: app)
        showAll.tap()

        let tree = app.buttons["Tree"].firstMatch
        XCTAssertTrue(tree.waitForExistence(timeout: 5))
        tree.tap()
        XCTAssertTrue(app.descendants(matching: .any)["chat-message-input"].firstMatch.isHittable)

        try self.rotateWindow(in: app, portrait: true)
        XCTAssertTrue(tree.waitForExistence(timeout: 5))
        XCTAssertTrue(tree.isSelected, "Losing the second pane keeps the chosen view")
        app.buttons["Close"].firstMatch.tap()
        XCTAssertTrue(tree.waitForNonExistence(timeout: 5))
        try self.rotateWindow(in: app, portrait: false)
        XCTAssertFalse(tree.exists, "A closed reader must not return with the second pane")

        self.scrollBack(to: showAll, in: app)
        showAll.tap()
        XCTAssertTrue(tree.waitForExistence(timeout: 5))
        app.descendants(matching: .any)["chat-message-input"].firstMatch.tap()
        try self.rotateWindow(in: app, portrait: true)
        if app.windows.firstMatch.frame.width < 800 {
            XCTAssertFalse(tree.exists)
            self.scrollBack(to: showAll, in: app)
            showAll.tap()
        }
        XCTAssertTrue(tree.waitForExistence(timeout: 5), "Opening again must replace the reader behind the chat")
    }

    func testLargeWindowKeepsTheArtifactAndTheSidebarChoice() throws {
        let app = try self.launchArtifactFixture()
        defer {
            app.terminate()
            XCUIDevice.shared.orientation = .portrait
        }
        try XCTSkipIf(app.windows.firstMatch.frame.width < 1300, "Needs room for sidebar, chat and artifact")
        let expand = app.buttons["chat-widget-expand"].firstMatch
        let close = app.buttons["chat-widget-close"].firstMatch
        let show = app.buttons.matching(identifier: "RootTabs.Sidebar.Show").firstMatch
        let hide = app.buttons.matching(identifier: "RootTabs.Sidebar.Hide").firstMatch
        self.scrollBack(to: expand, in: app)
        expand.tap()
        XCTAssertTrue(close.waitForExistence(timeout: 5))
        XCTAssertTrue(hide.exists)

        try self.rotateWindow(in: app, portrait: true)
        XCTAssertTrue(show.waitForExistence(timeout: 5), "The sidebar steps aside once all three no longer fit")
        XCTAssertTrue(close.isHittable)

        try self.rotateWindow(in: app, portrait: false)
        XCTAssertTrue(hide.waitForExistence(timeout: 5), "The sidebar returns once all three fit again")
        XCTAssertTrue(close.isHittable)

        let fill = app.buttons["chat-artifact-fill"].firstMatch
        fill.tap()
        XCTAssertTrue(hide.waitForNonExistence(timeout: 5), "Filling the window covers the sidebar too")
        XCTAssertTrue(close.isHittable)
        fill.tap()
        XCTAssertTrue(hide.waitForExistence(timeout: 5))
        hide.tap()
        XCTAssertTrue(show.waitForExistence(timeout: 5))
        close.tap()
        XCTAssertTrue(close.waitForNonExistence(timeout: 5))
        XCTAssertFalse(hide.exists, "Closing the artifact must not undo hiding the sidebar")
    }

    private func launchArtifactFixture() throws -> XCUIApplication {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication()
        app.launchArguments = [
            "--openclaw-initial-destination", "chat",
            "--openclaw-screenshot-mode",
            "--openclaw-artifact-fixture",
            "--openclaw-appearance", "light",
        ]
        app.launch()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 8))
        try self.requireExpandedWindow(in: app)
        try self.rotateWindow(in: app, portrait: false)
        XCTAssertTrue(app.buttons["chat-widget-expand"].firstMatch.waitForExistence(timeout: 30))
        return app
    }

    private func scrollBack(to element: XCUIElement, in app: XCUIApplication) {
        let start = app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.3))
        let end = app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.5))
        func isReachable() -> Bool {
            element.exists && element.isHittable && element.frame.minY > 110
        }
        for _ in 0..<8 where !isReachable() {
            start.press(forDuration: 0.05, thenDragTo: end)
        }
        XCTAssertTrue(isReachable())
    }

    /// Synthetic transport data exercises the real completed and streaming renderers.
    /// No fixture screenshots are attached as product evidence.
    func testAssistantAndStreamingResponsesShareComposerColumn() throws {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .landscapeLeft
        let app = XCUIApplication()
        app.launchArguments = [
            "--openclaw-initial-destination", "chat",
            "--openclaw-screenshot-mode", "--openclaw-ui-test-readiness",
            "--openclaw-sidebar-visibility", "hidden",
            "--openclaw-hold-initial-chat-run", "--openclaw-streaming-layout-fixture",
        ]
        app.launch()
        defer {
            app.terminate()
            XCUIDevice.shared.orientation = .portrait
        }
        try self.requireExpandedWindow(in: app)
        let composer = app.otherElements["chat-composer-surface"].firstMatch
        let completed = app.descendants(matching: .any)["chat-assistant-message-body"].firstMatch
        XCTAssertTrue(completed.waitForExistence(timeout: 30))
        XCTAssertTrue(composer.waitForExistence(timeout: 10))
        try self.rotateWindow(in: app, portrait: false)
        self.assertReply(completed, in: app)
        XCTAssertGreaterThan(completed.frame.width, 700, "Must detect the former 560pt assistant cap")

        let show = app.buttons.matching(identifier: "RootTabs.Sidebar.Show").firstMatch
        let hide = app.buttons.matching(identifier: "RootTabs.Sidebar.Hide").firstMatch
        show.tap()
        XCTAssertTrue(hide.waitForExistence(timeout: 5))
        self.assertReply(completed, in: app)
        hide.tap()
        XCTAssertTrue(show.waitForExistence(timeout: 5))

        let input = app.descendants(matching: .any)["chat-message-input"].firstMatch
        input.tap()
        input.typeText("Check streaming width")
        app.buttons["chat-send-message"].tap()
        let streaming = app.descendants(matching: .any)["chat-streaming-assistant-body"].firstMatch
        XCTAssertTrue(streaming.waitForExistence(timeout: 10))
        self.assertReply(streaming, in: app)
        XCTAssertGreaterThan(streaming.frame.width, 650, "Must detect the former streaming bubble cap")
        show.tap()
        XCTAssertTrue(hide.waitForExistence(timeout: 5))
        self.assertReply(streaming, in: app)
        try self.rotateWindow(in: app, portrait: true)
        self.assertReply(streaming, in: app)
    }

    func testTranscriptDragDismissesKeyboardAtComposerTop() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "Phone composer")
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        let app = self.launchColumnFixture()
        defer { app.terminate() }
        let input = app.textViews["chat-message-input"]
        XCTAssertTrue(input.waitForExistence(timeout: 30))
        input.tap()
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.keys.firstMatch.waitForExistence(timeout: 5))
        let composer = app.otherElements["chat-composer-surface"].firstMatch.frame
        let top = app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: composer.midX, dy: composer.minY))
        let start = top.withOffset(CGVector(dx: 0, dy: -120))
        start.press(forDuration: 0.05, thenDragTo: top.withOffset(CGVector(dx: 0, dy: -16)))
        XCTAssertTrue(keyboard.exists)
        let inside = top.withOffset(CGVector(dx: 0, dy: 36))
        XCTAssertLessThan(inside.screenPoint.y, keyboard.frame.minY)
        start.press(forDuration: 0.05, thenDragTo: inside)
        XCTAssertTrue(keyboard.waitForNonExistence(timeout: 3))
    }

    /// Spec §2: one width rule from the measured pane, on iPhone and on iPad in both orientations.
    func testTranscriptColumnFollowsWidthRule() throws {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        let app = self.launchColumnFixture()
        defer {
            app.terminate()
            XCUIDevice.shared.orientation = .portrait
        }
        let input = app.descendants(matching: .any)["chat-message-input"].firstMatch
        XCTAssertTrue(input.waitForExistence(timeout: 30))
        // A long prompt reaches the bubble cap; the fixture's own prompt is a single short line.
        input.tap()
        input.typeText(String(repeating: "Check how wide a long user message may grow. ", count: 6))
        app.buttons["chat-send-message"].tap()
        self.assertColumnGeometry(in: app, context: "portrait")

        // Only iPad landscape is free of horizontal safe areas that the pane excludes.
        guard UIDevice.current.userInterfaceIdiom == .pad else { return }
        try self.rotateWindow(in: app, portrait: false, minimumWidth: 0)
        self.assertColumnGeometry(in: app, context: "landscape")
        let show = app.buttons.matching(identifier: "RootTabs.Sidebar.Show").firstMatch
        let hide = app.buttons.matching(identifier: "RootTabs.Sidebar.Hide").firstMatch
        if hide.exists {
            hide.tap()
            XCTAssertTrue(show.waitForExistence(timeout: 5))
            self.assertColumnGeometry(in: app, context: "landscape-hidden-sidebar")
        }
    }

    /// The width rule ignores text size, and the largest size clips neither the header nor the composer.
    func testTranscriptColumnHoldsAtAccessibilityTextSize() throws {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        let app = self.launchColumnFixture(contentSize: "UICTContentSizeCategoryAccessibilityXXXL")
        defer {
            app.terminate()
            XCUIDevice.shared.orientation = .portrait
        }
        let input = app.descendants(matching: .any)["chat-message-input"].firstMatch
        XCTAssertTrue(input.waitForExistence(timeout: 30))
        let window = app.windows.firstMatch.frame
        let identity = app.descendants(matching: .any)["chat-agent-identity"].firstMatch
        let actions = app.buttons["Chat actions"].firstMatch
        let composer = app.otherElements["chat-composer-surface"].firstMatch
        for (name, element) in [("identity", identity), ("actions", actions), ("composer", composer)] {
            XCTAssertTrue(element.waitForExistence(timeout: 5), "\(name) is missing")
            XCTAssertTrue(window.contains(element.frame), "\(name) is clipped: \(element.frame) in \(window)")
        }
        XCTAssertTrue(identity.isHittable)
        XCTAssertTrue(actions.isHittable)
        XCTAssertTrue(input.isHittable)
        self.capture("accessibility-xxxl-column-portrait", in: app)
        self.assertColumnGeometry(in: app, context: "accessibility-xxxl-portrait")
        guard UIDevice.current.userInterfaceIdiom == .pad else { return }
        try self.rotateWindow(in: app, portrait: false, minimumWidth: 0)
        XCTAssertTrue(app.windows.firstMatch.frame.contains(composer.frame), "Composer is clipped in landscape")
        self.assertColumnGeometry(in: app, context: "accessibility-xxxl-landscape")
    }

    private func launchColumnFixture(contentSize: String? = nil) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = [
            "--openclaw-initial-destination", "chat",
            "--openclaw-screenshot-mode",
            "--openclaw-ui-test-readiness",
            "--openclaw-appearance", "light",
            "--openclaw-long-chat-fixture",
        ] + (contentSize.map { ["-UIPreferredContentSizeCategoryName", $0] } ?? [])
        app.launch()
        app.activate()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 8))
        return app
    }

    private func requireExpandedWindow(in app: XCUIApplication) throws {
        try XCTSkipUnless(self.hasExpandedWindow(app), "Requires expanded window space")
    }

    private static let isDuoSimulator =
        ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] == "iPhone19,4"

    private func hasExpandedWindow(_ app: XCUIApplication) -> Bool {
        let window = app.windows.firstMatch.frame
        return min(window.width, window.height) >= 500
    }

    /// Spec §2, restated: the UI test process cannot import the app's `ChatColumnLayout`.
    private static func expectedColumn(paneWidth: CGFloat) -> CGFloat {
        let margin: CGFloat = paneWidth < 700 ? 16 : 24
        return min(768, paneWidth - 2 * margin)
    }

    private static func expectedUserBubbleMax(column: CGFloat) -> CGFloat {
        (column < 600 ? 0.82 : 0.68) * column
    }

    private func sideStripWidth(in app: XCUIApplication) -> CGFloat {
        let window = app.windows.firstMatch.frame
        let toggles = ["RootTabs.Sidebar.Show", "RootTabs.Sidebar.Hide"].map { app.buttons[$0].firstMatch }
        return toggles.contains { $0.exists && $0.frame.minX > window.midX } ? 84 : 0
    }

    private func usablePane(in app: XCUIApplication) -> CGRect {
        var pane = app.descendants(matching: .any)["chat-transcript"].firstMatch.frame
        pane.size.width -= self.sideStripWidth(in: app)
        return pane
    }

    /// A reply spans the column: it ends on the column's trailing edge and starts on its leading
    /// edge, or one avatar gutter (30pt avatar + 8pt gap) inside it where the avatar shows.
    private func assertReply(_ reply: XCUIElement, in app: XCUIApplication, context: String = "") {
        let pane = self.usablePane(in: app)
        let composer = app.otherElements["chat-composer-surface"].firstMatch.frame
        let column = Self.expectedColumn(paneWidth: pane.width)
        let replyFrame = reply.frame
        print("Column \(context): pane=\(pane) column=\(column) composer=\(composer) reply=\(replyFrame)")
        XCTAssertGreaterThan(replyFrame.height, 0, context)
        let compactPhone = UIDevice.current.userInterfaceIdiom == .phone && pane.width < 700
        XCTAssertEqual(composer.width, compactPhone ? pane.width - 16 : column, accuracy: 1, context)
        XCTAssertEqual(composer.midX, pane.midX, accuracy: 1, "\(context): composer is not centred")
        XCTAssertEqual(replyFrame.maxX, pane.midX + column / 2, accuracy: 1, context)
        let gutter = replyFrame.minX - (pane.midX - column / 2)
        XCTAssertTrue(
            abs(gutter) <= 1 || (self.hasExpandedWindow(app) && abs(gutter - 38) <= 1),
            "\(context): reply is inset by \(gutter)pt instead of spanning the column")
    }

    private func assertColumnGeometry(in app: XCUIApplication, context: String) {
        let transcript = app.descendants(matching: .any)["chat-transcript"].firstMatch
        let reply = app.descendants(matching: .any)["chat-assistant-message-body"].firstMatch
        XCTAssertTrue(transcript.waitForExistence(timeout: 10), context)
        XCTAssertTrue(reply.waitForExistence(timeout: 10), context)
        self.assertReply(reply, in: app, context: context)
        let pane = self.usablePane(in: app)
        let column = Self.expectedColumn(paneWidth: pane.width)
        let users = app.descendants(matching: .any).matching(identifier: "chat-user-message-body")
            .allElementsBoundByIndex.filter { $0.exists && $0.frame.intersects(pane) }
        XCTAssertFalse(users.isEmpty, "\(context): no user bubble on screen")
        for user in users {
            XCTAssertLessThanOrEqual(
                user.frame.width,
                Self.expectedUserBubbleMax(column: column) + 1,
                "\(context): user bubble exceeds the rule's cap")
            if user.label == "You" {
                XCTAssertEqual(user.frame.maxX, pane.midX + column / 2, accuracy: 1, context)
            } else {
                XCTAssertEqual(user.frame.minX, pane.midX - column / 2, accuracy: 1, context)
            }
        }
        self.capture("column-\(context)", in: app)
    }

    private func assertDraft(_ draft: String, in input: XCUIElement) {
        // Use XCUI's normal snapshot synchronization rather than a second deadline
        // that can expire while a successful accessibility query is still running.
        let started = Date()
        let actual = input.value as? String
        print("Draft snapshot in \(Date().timeIntervalSince(started))s: \(String(describing: actual))")
        XCTAssertEqual(actual, draft)
    }

    private func rotateWindow(in app: XCUIApplication, portrait: Bool, minimumWidth: CGFloat = 800) throws {
        let window = app.windows.firstMatch
        let orientation = NSPredicate { _, _ in
            MainActor.assumeIsolated {
                let bounds = window.frame
                return portrait
                    ? bounds.width < bounds.height
                    : bounds.width >= minimumWidth && bounds.width > bounds.height
            }
        }
        guard !orientation.evaluate(with: window) else { return }
        try XCTSkipIf(Self.isDuoSimulator, "XCUIDevice does not rotate the iPhone Duo simulator")
        // The Duo's inner display can be naturally wide. Toggle the device axis
        // once and verify the active window, rather than assuming portrait is tall.
        switch XCUIDevice.shared.orientation {
        case .landscapeLeft, .landscapeRight:
            XCUIDevice.shared.orientation = .portrait
        default:
            XCUIDevice.shared.orientation = .landscapeLeft
        }
        self.expectation(for: orientation, evaluatedWith: window)
        self.waitForExpectations(timeout: 10)
    }

    private func capture(_ name: String, in app: XCUIApplication) {
        let attachment = XCTAttachment(screenshot: app.windows.firstMatch.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        self.add(attachment)
    }
}
