import UIKit
import XCTest

extension OpenClawSnapshotUITests {
    func testAutomationDashboardReturnsToTheSameJob() throws {
        let target = ScreenshotTarget(initialTab: "chat", initialDestination: "cron", name: "automation-dashboard")
        self.launchApp(for: target, appearance: "light", additionalArguments: ["--openclaw-info-populated"])
        let app = try XCTUnwrap(self.app)
        let row = app.buttons["automation-sweep"]
        XCTAssertTrue(row.waitForExistence(timeout: 8))
        row.tap()
        let more = app.buttons["More"]
        more.tap()
        app.buttons["Open in Dashboard"].tap()
        let done = app.buttons["DashboardPage.Close"]
        XCTAssertTrue(done.waitForExistence(timeout: 8))
        XCTAssertEqual(done.label, "Done")
        done.tap()
        XCTAssertTrue(more.waitForExistence(timeout: 8))
        XCTAssertTrue(more.isHittable)
        XCTAssertTrue(app.staticTexts["Screenshot sweep"].exists)
        XCTAssertFalse(done.exists)

        more.tap()
        app.buttons["Delete automation"].tap()
        let confirm = app.alerts["Delete automation?"]
        XCTAssertTrue(confirm.waitForExistence(timeout: 8))
        confirm.buttons["Cancel"].tap()
        XCTAssertTrue(app.staticTexts["Screenshot sweep"].exists)
    }

    /// Rows scrolled under a sidebar destination's bar fade out; they never meet an opaque band and a hairline.
    func testAutomationsListFadesUnderItsBar() throws {
        let target = ScreenshotTarget(initialTab: "chat", initialDestination: "cron", name: "automations-scroll-edge")
        for appearance in ["dark", "light"] {
            self.launchApp(for: target, appearance: appearance, additionalArguments: [
                "--openclaw-info-populated", "--openclaw-automations-long-list",
            ])
            let app = try XCTUnwrap(self.app)
            let add = app.buttons["New automation"]
            XCTAssertTrue(app.buttons["automation-sweep"].waitForExistence(timeout: 8))
            XCTAssertTrue(add.exists)
            let row = app.buttons["automation-sweep"]
            let origin = app.coordinate(withNormalizedOffset: .zero)
            let x = app.frame.midX, y = app.frame.height * 0.75
            // Slow drags without a fling, until the first row sits under the bar.
            for _ in 0..<4 where row.frame.minY > add.frame.maxY {
                let distance = row.frame.minY - add.frame.midY
                origin.withOffset(CGVector(dx: x, dy: y)).press(
                    forDuration: 0.05,
                    thenDragTo: origin.withOffset(CGVector(dx: x, dy: y - distance)),
                    withVelocity: .slow,
                    thenHoldForDuration: 0.5)
            }
            XCTAssertTrue(
                row.frame.minY < add.frame.maxY + 8,
                "The first row must sit under the bar for this check")
            self.attachScreenshot(named: "automations-scrolled-\(appearance)")
            let screenshot = app.screenshot().image
            let step = try Self.largestEdgeStep(
                in: screenshot,
                // The page margin left of the list: only the background and the bar's edge effect draw there.
                columns: 4...16,
                rows: add.frame.minY...(add.frame.maxY + 40))
            XCTAssertLessThan(step, 12, "A hard line runs under the Automations bar (\(appearance), step \(step))")
        }
    }

    /// The largest brightness change between two neighbouring pixel rows, averaged across the given columns (points).
    private static func largestEdgeStep(
        in image: UIImage,
        columns: ClosedRange<CGFloat>,
        rows: ClosedRange<CGFloat>) throws -> Double
    {
        let cgImage = try XCTUnwrap(image.cgImage)
        let width = cgImage.width, height = cgImage.height
        var pixels = [UInt8](repeating: 0, count: width * height)
        let context = try XCTUnwrap(CGContext(
            data: &pixels,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: width,
            space: CGColorSpaceCreateDeviceGray(),
            bitmapInfo: CGImageAlphaInfo.none.rawValue))
        context.draw(cgImage, in: CGRect(x: 0, y: 0, width: width, height: height))
        let scale = CGFloat(width) / image.size.width
        let x0 = Int(columns.lowerBound * scale), x1 = Int(columns.upperBound * scale)
        let y0 = max(0, Int(rows.lowerBound * scale)), y1 = min(height - 2, Int(rows.upperBound * scale))
        func mean(_ y: Int) -> Double {
            (x0..<x1).reduce(0.0) { $0 + Double(pixels[y * width + $1]) } / Double(x1 - x0)
        }
        return (y0..<y1).map { abs(mean($0 + 1) - mean($0)) }.max() ?? 0
    }
}
