import XCTest

extension OpenClawSnapshotUITests {
    private static let sessionFamiliesTarget = ScreenshotTarget(
        initialTab: "control",
        initialDestination: "sessions",
        name: "session-families")

    private static let sessionFamiliesArguments = ["--openclaw-session-families-fixture", "--openclaw-reset-onboarding"]

    private static func familyKey(_ key: String) -> String {
        "agent:main:family-\(key)"
    }

    /// Scrolls the list up until `element` can take a tap.
    private func revealFamilyElement(_ element: XCUIElement, in app: XCUIApplication) {
        for _ in 0..<4 where !(element.exists && element.isHittable) {
            app.swipeUp()
        }
        XCTAssertTrue(element.waitForExistence(timeout: 5))
        XCTAssertTrue(element.isHittable)
    }

    /// A parent shows its children indented under it, five at first; "Show more" adds five per tap, and the
    /// chevron closes and reopens the family. A child with its own group sits in that group.
    func testSessionFamiliesOnTheSessionsPage() throws {
        try XCTSkipIf(UIDevice.current.userInterfaceIdiom != .phone, "Phone Sessions page")
        for appearance in ["light", "dark"] {
            self.launchApp(
                for: Self.sessionFamiliesTarget,
                appearance: appearance,
                additionalArguments: Self.sessionFamiliesArguments)
            let app = try XCTUnwrap(self.app)
            func row(_ key: String) -> XCUIElement {
                app.buttons["SessionDashboard.Session.\(Self.familyKey(key))"]
            }
            let parent = row("website")
            let child = row("audit")
            XCTAssertTrue(parent.waitForExistence(timeout: 8))
            XCTAssertTrue(child.exists)
            XCTAssertGreaterThan(child.frame.minX, parent.frame.minX, "The child is indented under its parent")
            XCTAssertGreaterThan(child.frame.minY, parent.frame.minY)
            XCTAssertTrue(row("copy").exists, "A child with its own group is listed in that group")
            self.attachScreenshot(named: "sessions-families-\(appearance)")

            let disclosure = app.buttons["SessionFamily.Disclosure.\(Self.familyKey("website"))"]
            disclosure.tap()
            XCTAssertTrue(child.waitForNonExistence(timeout: 5))
            self.attachScreenshot(named: "sessions-families-collapsed-\(appearance)")
            disclosure.tap()
            XCTAssertTrue(child.waitForExistence(timeout: 5))

            XCTAssertTrue(row("launch-5").exists)
            XCTAssertFalse(row("launch-6").exists)
            let more = app.buttons["SessionDashboard.ShowMore.\(Self.familyKey("launch"))"]
            self.revealFamilyElement(more, in: app)
            XCTAssertEqual(more.label, "Show more")
            self.attachScreenshot(named: "sessions-families-show-more-\(appearance)")
            more.tap()
            XCTAssertTrue(row("launch-10").waitForExistence(timeout: 5))
            XCTAssertFalse(row("launch-11").exists)
            self.revealFamilyElement(more, in: app)
            XCTAssertEqual(more.label, "Show more")
            self.attachScreenshot(named: "sessions-families-ten-\(appearance)")
            more.tap()
            XCTAssertTrue(row("launch-12").waitForExistence(timeout: 5))
            XCTAssertFalse(more.exists)
        }
    }

    func testShowOneMoreRevealsLastChildOnFirstTap() throws {
        try XCTSkipIf(UIDevice.current.userInterfaceIdiom != .phone, "Phone Sessions page")
        self.launchApp(
            for: Self.sessionFamiliesTarget,
            additionalArguments: Self.sessionFamiliesArguments + ["--openclaw-family-unread-failures"])
        let app = try XCTUnwrap(self.app)
        let more = app.buttons["SessionDashboard.ShowMore.\(Self.familyKey("launch"))"]
        let lastChild = app.buttons["SessionDashboard.Session.\(Self.familyKey("launch-11"))"]
        self.revealFamilyElement(more, in: app)
        XCTAssertTrue(app.buttons["SessionDashboard.Session.\(Self.familyKey("launch-10"))"].exists)
        XCTAssertFalse(lastChild.exists)
        more.tap()
        let revealed = lastChild.waitForExistence(timeout: 5)
        self.attachScreenshot(named: "sessions-family-after-first-tap")
        XCTAssertTrue(revealed, "One tap must reveal child 11 past the five already visible unread failures")
        XCTAssertFalse(more.exists)
    }

    /// The drawer nests the same families, with the same chevron and "Show more".
    func testSessionFamiliesInTheSidebar() throws {
        try XCTSkipIf(UIDevice.current.userInterfaceIdiom != .phone, "Phone sidebar")
        for appearance in ["light", "dark"] {
            self.launchApp(
                for: Self.chatScreenshotTarget,
                appearance: appearance,
                initialSidebarVisible: true,
                additionalArguments: Self.sessionFamiliesArguments)
            let app = try XCTUnwrap(self.app)
            func row(_ title: String) -> XCUIElement {
                app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", title)).firstMatch
            }
            let parent = row("Website refresh")
            let child = row("Landing page audit")
            XCTAssertTrue(parent.waitForExistence(timeout: 8))
            let disclosure = app.buttons["SessionFamily.Disclosure.\(Self.familyKey("website"))"]
            XCTAssertFalse(child.exists)
            XCTAssertEqual(disclosure.label, "Show Sub-sessions")
            self.attachScreenshot(named: "sidebar-families-collapsed-\(appearance)")
            disclosure.tap()
            XCTAssertTrue(child.waitForExistence(timeout: 5))
            XCTAssertGreaterThan(child.frame.minX, parent.frame.minX, "The child is indented under its parent")
            self.attachScreenshot(named: "sidebar-families-\(appearance)")

            if appearance == "light" {
                app.terminate()
                app.launch()
                XCTAssertTrue(child.waitForExistence(timeout: 8))
                XCTAssertEqual(disclosure.label, "Hide Sub-sessions")
            }
            disclosure.tap()
            XCTAssertTrue(child.waitForNonExistence(timeout: 5))
            if appearance == "light" {
                app.terminate()
                app.launch()
                XCTAssertTrue(disclosure.waitForExistence(timeout: 8))
                XCTAssertEqual(disclosure.label, "Show Sub-sessions")
                XCTAssertFalse(child.exists)
            }

            let launch = app.buttons["SessionFamily.Disclosure.\(Self.familyKey("launch"))"]
            self.revealFamilyElement(launch, in: app)
            launch.tap()
            let more = app.buttons["RootTabs.Sidebar.ShowMore.\(Self.familyKey("launch"))"]
            self.revealFamilyElement(more, in: app)
            XCTAssertFalse(row("Write the release notes").exists)
            more.tap()
            XCTAssertTrue(row("Write the release notes").waitForExistence(timeout: 5))
            self.attachScreenshot(named: "sidebar-families-show-more-\(appearance)")
            for _ in 0..<4 where !launch.isHittable {
                app.swipeDown()
            }
            launch.tap()
        }
    }
}
