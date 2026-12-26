import UIKit
import Vision
import XCTest

extension OpenClawSnapshotUITests {
    func testMessageTimesAppearOnlyWhileHoldingLeftDrag() throws {
        XCUIDevice.shared.orientation = .portrait
        self.launchApp(
            for: Self.chatScreenshotTarget,
            appearance: "light",
            additionalArguments: ["--openclaw-reaction-tool-fixture"])
        let app = try XCTUnwrap(self.app)
        let first = app.staticTexts["Hello"]
        XCTAssertTrue(first.waitForExistence(timeout: 5))
        let before = first.frame
        let expectedLines = ["Hello", "Hi! I’m here.", "Great", "React to my message with an emoji"].map {
            app.staticTexts[$0].frame.midY
        }
        let body = app.descendants(matching: .any)["chat-user-message-body"].firstMatch
        let clock = try XCTUnwrap(body.value as? String)
        XCTAssertTrue(clock.contains(":"), "VoiceOver must get the time without dragging")
        XCTAssertFalse(app.staticTexts["Just now"].exists)
        XCTAssertFalse(app.staticTexts[clock].exists)

        // The column is visual only. Inspect its actual pixels instead of manufacturing
        // accessibility elements or a latched debug state for the test.
        let screenshot = try self.heldClockScreenshot(on: first, named: "clock-held")
        let lines = try self.clockLines(screenshot, height: app.frame.height)
        XCTAssertEqual(lines.count, expectedLines.count, "One clock for each message, none for the tool row")
        for (clockY, messageY) in zip(lines, expectedLines) {
            XCTAssertEqual(clockY, messageY, accuracy: 7, "Clock must sit on its message’s first text line")
        }
        XCTAssertEqual(first.frame, before, "The first visible message must spring back without a vertical shift")
        XCTAssertTrue(try self.clockLines(XCUIScreen.main.screenshot(), height: app.frame.height).isEmpty)
    }

    func testOlderMessageTimesStayWithEachBubbleAndPhoto() throws {
        XCUIDevice.shared.orientation = .portrait
        self.launchApp(
            for: Self.chatScreenshotTarget,
            appearance: "light",
            additionalArguments: ["--openclaw-clock-media-fixture"])
        let app = try XCTUnwrap(self.app)
        let first = app.staticTexts["From yesterday"]
        let photo = app.descendants(matching: .any).matching(NSPredicate(
            format: "label == %@ OR label == %@",
            "Mountain view",
            "landscape.png")).firstMatch
        XCTAssertTrue(first.waitForExistence(timeout: 5))
        XCTAssertTrue(photo.waitForExistence(timeout: 5))
        let centers = [first.frame.midY, app.staticTexts["Here’s the view"].frame.midY, photo.frame.midY]
        let held = try self.heldClockScreenshot(on: first, named: "clock-media-held")
        let yesterday = Date.now.addingTimeInterval(-86400).formatted(.dateTime.month(.abbreviated).day())
        let lines = try self.clockLines(held, height: app.frame.height, expectedDay: yesterday)
        XCTAssertEqual(lines.count, 3)
        for (line, center) in zip(lines, centers) {
            XCTAssertEqual(line, center, accuracy: 12, "Each time belongs beside its message or photo")
        }
    }

    func testFirstVisibleOlderDateStaysInsideScrolledTranscript() throws {
        XCUIDevice.shared.orientation = .portrait
        self.launchApp(
            for: Self.chatScreenshotTarget,
            appearance: "light",
            additionalArguments: ["--openclaw-clock-media-fixture", "--openclaw-clock-long-fixture"])
        let app = try XCTUnwrap(self.app)
        let transcript = try self.chatTranscript(in: app)
        let first = app.staticTexts["Field note 1"]
        XCTAssertTrue(app.staticTexts["Field note 24"].waitForExistence(timeout: 5))
        for _ in 0..<6 {
            transcript.swipeDown()
        }
        XCTAssertTrue(first.waitForExistence(timeout: 5))
        var resting = first.frame
        for _ in 0..<10 {
            Thread.sleep(forTimeInterval: 0.3)
            if first.frame == resting { break }
            resting = first.frame
        }
        // Lift the first message until its line sits too close to the top edge for a date above it.
        let desired = resting.minY - 20
        let middle = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.55))
        var slop: CGFloat = 10
        for _ in 0..<5 {
            let delta = desired - first.frame.minY
            if abs(delta) <= 3 { break }
            let request = delta + (delta < 0 ? -slop : slop)
            let start = first.frame.minY
            middle.press(
                forDuration: 0.05,
                thenDragTo: middle.withOffset(CGVector(dx: 0, dy: request)),
                withVelocity: .slow,
                thenHoldForDuration: 0.4)
            let moved = first.frame.minY - start
            if abs(moved) > 1 { slop = max(0, abs(request) - abs(moved)) }
        }
        let before = first.frame
        XCTAssertEqual(before.minY, desired, accuracy: 5)
        let held = try self.heldClockScreenshot(on: app.staticTexts["Field note 6"], named: "clock-top-held")
        let rail = try self.railText(held, height: app.frame.height)
        func day(_ daysAgo: Double) throws -> CGRect {
            let name = Date.now.addingTimeInterval(-86400 * daysAgo).formatted(.dateTime.month(.abbreviated).day())
            let boxes = rail.filter { $0.text == name }.map(\.box)
            XCTAssertEqual(boxes.count, 1, "\(name) should appear once, beside its first visible message")
            return try XCTUnwrap(boxes.first)
        }
        let older = try day(2)
        let newer = try day(1)
        let times = rail.filter { $0.text.range(of: #"[0-9]{1,2}:[0-9]{2}"#, options: .regularExpression) != nil }
            .map(\.box).sorted { $0.minY < $1.minY }
        XCTAssertGreaterThan(times.count, 2)
        let firstTime = try XCTUnwrap(times.first)
        XCTAssertEqual(firstTime.midY, before.midY, accuracy: 7, "The first time stays on its message line")
        XCTAssertGreaterThanOrEqual(older.minY, firstTime.maxY - 2, "With no room above, the date sits below its time")
        XCTAssertGreaterThanOrEqual(older.minY, resting.minY - 6, "The date stays below the transcript's top edge")
        XCTAssertGreaterThanOrEqual(newer.minY, older.maxY - 2, "The next day's date must not overlap the first")
        XCTAssertEqual(first.frame, before, "Releasing the drag must not scroll the transcript")
    }

    private func heldClockScreenshot(on message: XCUIElement, named name: String) throws -> XCUIScreenshot {
        let app = try XCTUnwrap(self.app)
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: message.frame.midY / app.frame.height))
        let end = start.withOffset(CGVector(dx: -85, dy: 3))
        var held: XCUIScreenshot?
        let timer = Timer(timeInterval: 2, repeats: false) { _ in
            MainActor.assumeIsolated { held = XCUIScreen.main.screenshot() }
        }
        RunLoop.main.add(timer, forMode: .common)
        defer { timer.invalidate() }
        start.press(forDuration: 0.07, thenDragTo: end, withVelocity: .fast, thenHoldForDuration: 3)
        let screenshot = try XCTUnwrap(held)
        let attachment = XCTAttachment(screenshot: screenshot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        self.add(attachment)
        return screenshot
    }

    /// Text recognized in the time column, in points, top to bottom.
    private func railText(_ screenshot: XCUIScreenshot, height: CGFloat) throws -> [(text: String, box: CGRect)] {
        let recognition = VNRecognizeTextRequest()
        recognition.recognitionLevel = .accurate
        recognition.usesLanguageCorrection = false
        let image = try XCTUnwrap(screenshot.image.cgImage)
        let edge = (CGFloat(image.width) * 0.82).rounded(.up)
        let y = (CGFloat(image.height) * 0.16).rounded(.up)
        let rail = CGRect(x: edge, y: y, width: CGFloat(image.width) - edge, height: CGFloat(image.height) * 0.68)
        try VNImageRequestHandler(cgImage: XCTUnwrap(image.cropping(to: rail))).perform([recognition])
        let scale = height / CGFloat(image.height)
        return (recognition.results ?? []).compactMap { result in
            guard let text = result.topCandidates(1).first?.string else { return nil }
            let box = result.boundingBox
            return (text, CGRect(
                x: (rail.minX + box.minX * rail.width) * scale,
                y: (rail.minY + (1 - box.maxY) * rail.height) * scale,
                width: box.width * rail.width * scale,
                height: box.height * rail.height * scale))
        }
    }

    private func clockLines(
        _ screenshot: XCUIScreenshot,
        height: CGFloat,
        expectedDay: String? = nil) throws -> [CGFloat]
    {
        let recognition = VNRecognizeTextRequest()
        recognition.recognitionLevel = .accurate
        recognition.usesLanguageCorrection = false
        // Restrict recognition to the rail: full-screen OCR can join a bubble and a clock
        // into a single line. Exclude the stationary header and composer.
        let image = try XCTUnwrap(screenshot.image.cgImage)
        let edge = (CGFloat(image.width) * 0.82).rounded(.up)
        let y = (CGFloat(image.height) * 0.16).rounded(.up)
        let rail = CGRect(x: edge, y: y, width: CGFloat(image.width) - edge, height: CGFloat(image.height) * 0.68)
        try VNImageRequestHandler(cgImage: XCTUnwrap(image.cropping(to: rail))).perform([recognition])
        if let expectedDay {
            let days = (recognition.results ?? []).filter { $0.topCandidates(1).first?.string == expectedDay }
            XCTAssertEqual(days.count, 1, "Only the first visible message should show the date")
            if let day = days.first {
                XCTAssertEqual(day.boundingBox.maxY, recognition.results?.map(\.boundingBox.maxY).max() ?? 0)
            }
        }
        return (recognition.results ?? []).filter {
            $0.topCandidates(1).first?.string
                .range(of: #"[0-9]{1,2}:[0-9]{2}"#, options: .regularExpression) != nil
        }.map { (y + (1 - $0.boundingBox.midY) * rail.height) / CGFloat(image.height) * height }.sorted()
    }
}
