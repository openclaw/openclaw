import XCTest

extension OpenClawSnapshotUITests {
    func testKnownSettingsAccountSurvivesReopeningAndRelaunch() async throws {
        let raw = ProcessInfo.processInfo.environment["OPENCLAW_IOS_SETTINGS_ACCOUNT_URL"]
        try XCTSkipUnless(raw != nil, "Requires --settings-account loopback Gateway")
        let url = try XCTUnwrap(raw.flatMap(URL.init(string:)))
        func control(_ action: String) async throws -> [String: Int] {
            var request = URLRequest(url: url.appendingPathComponent("settings-account/" + action))
            request.httpMethod = "POST"
            let (data, _) = try await URLSession.shared.data(for: request)
            return try JSONDecoder().decode([String: Int].self, from: data)
        }
        // Type the fixture's exact setup code. Other simulators can overwrite the shared pasteboard.
        var components = try XCTUnwrap(URLComponents(url: url, resolvingAgainstBaseURL: false))
        components.scheme = "ws"
        let address = try XCTUnwrap(components.url).absoluteString
        let setupCode = try JSONEncoder().encode(["url": address, "token": "synthetic-settings-test"])
            .base64EncodedString()
        let app = XCUIApplication()
        self.app = app
        app.launchArguments = [
            "--openclaw-reset-onboarding", "--openclaw-initial-tab", "chat", "--openclaw-initial-destination", "chat",
            "--openclaw-appearance", "dark", "-AppleLanguages", "(en)", "-AppleLocale", "en_US",
        ]
        app.launch()
        XCTAssertTrue(app.buttons["Continue"].waitForExistence(timeout: 15))
        app.buttons["Continue"].tap()
        XCTAssertTrue(app.buttons["Connect Manually"].waitForExistence(timeout: 10))
        app.buttons["Connect Manually"].tap()
        let field = app.textFields["Enter setup code"]
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        field.typeText(setupCode)
        app.buttons["Apply"].tap()
        XCTAssertTrue(app.staticTexts["You're connected"].waitForExistence(timeout: 45))
        app.buttons["Go to Chat"].tap()
        let fixture = try await control("release")
        XCTAssertGreaterThan(fixture["operatorConnections"] ?? 0, 0, "The app must be paired to this test's Gateway")
        func openSettings() throws {
            let destination = app.buttons["RootTabs.Sidebar.Destination.settings"]
            if !destination.isHittable {
                try self.openSidebarWithSlowEdgeDrag()
            }
            XCTAssertTrue(destination.wait(for: \.isHittable, toEqual: true, timeout: 5))
            destination.tap()
            XCTAssertTrue(app.descendants(matching: .any)["SettingsHub.Native"].waitForExistence(timeout: 5))
        }
        let close = app.buttons["SettingsHub.Close"]
        let name = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "Avery Quinn"))
            .firstMatch
        try openSettings()
        XCTAssertTrue(name.waitForExistence(timeout: 8))
        let header = app.descendants(matching: .any)["SettingsHub.Account"].firstMatch
        // The combined accessibility element can be just the name. Sample the visible leading portrait
        // at the account row's midline, from the window rather than the accessibility element's screenshot.
        @MainActor @Sendable func showsFixturePortrait() -> Bool {
            guard header.exists else { return false }
            let window = app.windows.firstMatch
            guard let image = window.screenshot().image.cgImage else { return false }
            let scale = CGFloat(image.width) / window.frame.width
            let centerY = (header.frame.midY - window.frame.minY) * scale
            let sample = CGRect(x: CGFloat(image.width) * 0.16 - 2, y: centerY - 2, width: 4, height: 4)
            guard let center = image.cropping(to: sample) else { return false }
            var pixel = [UInt8](repeating: 0, count: 4)
            pixel.withUnsafeMutableBytes { bytes in
                let context = CGContext(
                    data: bytes.baseAddress,
                    width: 1,
                    height: 1,
                    bitsPerComponent: 8,
                    bytesPerRow: 4,
                    space: CGColorSpaceCreateDeviceRGB(),
                    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
                context?.draw(center, in: CGRect(x: 0, y: 0, width: 1, height: 1))
            }
            return pixel[0] > 200 && pixel[1] > 65 && pixel[1] < 195 && pixel[2] < 45
        }
        let portrait = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            MainActor.assumeIsolated { showsFixturePortrait() }
        }, object: nil)
        let warm = await XCTWaiter.fulfillment(of: [portrait], timeout: 5)
        self.attachScreenshot(named: "settings-known")
        var rendered = [Bool]()
        var visible = [Bool]()
        var avatarReads: Int?
        for visit in 1...5 {
            close.tap()
            _ = try await control(visit == 4 ? "reconnect" : "hold")
            if visit == 5 {
                app.terminate()
                app.launchArguments.removeAll { $0 == "--openclaw-reset-onboarding" }
                app.launch()
            }
            try openSettings()
            self.attachScreenshot(named: "settings-reopen-\(visit)")
            visible.append(name.exists)
            rendered.append(showsFixturePortrait())
            let reads = try await control("release")
            XCTAssertTrue(name.waitForExistence(timeout: 12))
            avatarReads = reads["avatarReads"]
        }
        XCTAssertEqual(visible, [true, true, true, true, true], "Three sheet opens, reconnect, process restart")
        XCTAssertEqual(warm, .completed)
        XCTAssertEqual(rendered, [true, true, true, true, true], "Known portrait before releasing the profile response")
        XCTAssertEqual(avatarReads, 1, "Reuse the same portrait after reconnect and relaunch")
    }
}
