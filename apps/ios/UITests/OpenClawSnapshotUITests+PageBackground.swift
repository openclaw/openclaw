import UIKit
import XCTest

extension OpenClawSnapshotUITests {
    /// Pages opened from the sidebar sit on the chat's own background, in dark and light.
    /// Each page is also captured scrolled, with its rows passing under the bar.
    func testSidebarPagesShareTheChatBackground() throws {
        self.continueAfterFailure = true
        let pages: [(destination: String, arguments: [String])] = [
            ("cron", ["--openclaw-info-populated", "--openclaw-automations-long-list"]),
            ("usage", ["--openclaw-usage-fixture"]),
            ("files", []),
            ("sessions", []),
        ]
        for appearance in ["dark", "light"] {
            self.launchApp(
                for: ScreenshotTarget(initialTab: "chat", initialDestination: "chat", name: "page-background-chat"),
                appearance: appearance)
            let chatApp = try XCTUnwrap(self.app)
            Thread.sleep(forTimeInterval: 1.5)
            self.attachScreenshot(named: "bg-\(appearance)-chat")
            let chat = try Self.marginColor(in: chatApp.screenshot().image)
            self.recordColor(chat, named: "bg-\(appearance)-chat")

            for page in pages {
                self.launchApp(
                    for: ScreenshotTarget(
                        initialTab: "chat",
                        initialDestination: page.destination,
                        name: "page-background-\(page.destination)"),
                    appearance: appearance,
                    additionalArguments: page.arguments)
                let app = try XCTUnwrap(self.app)
                Thread.sleep(forTimeInterval: 2)
                let name = "bg-\(appearance)-\(page.destination)"
                self.attachScreenshot(named: name)
                let margin = try Self.marginColor(in: app.screenshot().image)
                self.recordColor(margin, named: name)
                XCTAssertLessThanOrEqual(
                    Self.distance(margin, chat), 3,
                    "\(page.destination) (\(appearance)) draws \(margin) behind its content; the chat draws \(chat)")

                Self.slowDrag(in: app, by: app.frame.height * 0.3)
                self.attachScreenshot(named: name + "-scrolled")
            }
            try self.captureSheets(appearance: appearance)
        }
    }

    /// Sheets keep their own material; these captures only show them next to the pages.
    private func captureSheets(appearance: String) throws {
        self.launchApp(
            for: ScreenshotTarget(initialTab: "chat", initialDestination: "cron", name: "page-background-cron-detail"),
            appearance: appearance,
            additionalArguments: ["--openclaw-info-populated"])
        let app = try XCTUnwrap(self.app)
        let row = app.buttons["automation-sweep"]
        if row.waitForExistence(timeout: 8) {
            row.tap()
            Thread.sleep(forTimeInterval: 2)
            self.attachScreenshot(named: "sheet-\(appearance)-automation-detail")
        }
        self.launchApp(
            for: ScreenshotTarget(initialTab: "settings", initialDestination: "settings", name: "page-background-settings"),
            appearance: appearance)
        Thread.sleep(forTimeInterval: 2)
        self.attachScreenshot(named: "sheet-\(appearance)-settings")
    }

    /// Average color of a thin strip in the page margin, halfway down the screen.
    static func marginColor(in image: UIImage) throws -> [Int] {
        let cgImage = try XCTUnwrap(image.cgImage)
        let width = cgImage.width, height = cgImage.height
        var pixels = [UInt8](repeating: 0, count: width * height * 4)
        let context = try XCTUnwrap(CGContext(
            data: &pixels, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
            space: CGColorSpace(name: CGColorSpace.sRGB)!,
            bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        context.draw(cgImage, in: CGRect(x: 0, y: 0, width: width, height: height))
        let scale = CGFloat(width) / image.size.width
        let xs = Int(2 * scale)..<Int(6 * scale)
        let ys = Int((image.size.height / 2 - 20) * scale)..<Int((image.size.height / 2 + 20) * scale)
        var sum = [0, 0, 0]
        for y in ys {
            for x in xs {
                for channel in 0..<3 { sum[channel] += Int(pixels[(y * width + x) * 4 + channel]) }
            }
        }
        let count = xs.count * ys.count
        return sum.map { Int((Double($0) / Double(count)).rounded()) }
    }

    static func distance(_ lhs: [Int], _ rhs: [Int]) -> Int {
        zip(lhs, rhs).map { abs($0 - $1) }.max() ?? .max
    }

    /// A slow drag without a fling, so the content stays where the finger left it.
    static func slowDrag(in app: XCUIApplication, by distance: CGFloat) {
        let origin = app.coordinate(withNormalizedOffset: .zero)
        let x = app.frame.midX, y = app.frame.height * 0.7
        origin.withOffset(CGVector(dx: x, dy: y)).press(
            forDuration: 0.05,
            thenDragTo: origin.withOffset(CGVector(dx: x, dy: y - distance)),
            withVelocity: .slow,
            thenHoldForDuration: 0.5)
        Thread.sleep(forTimeInterval: 0.6)
    }

    private func recordColor(_ color: [Int], named name: String) {
        let hex = color.map { String(format: "%02X", $0) }.joined()
        let attachment = XCTAttachment(string: "#" + hex)
        attachment.name = name + "-margin"
        attachment.lifetime = .keepAlways
        self.add(attachment)
    }
}
