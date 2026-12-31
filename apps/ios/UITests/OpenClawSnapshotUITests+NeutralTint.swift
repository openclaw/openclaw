import UIKit
import XCTest

extension OpenClawSnapshotUITests {
    /// A toolbar button that names no color uses primary ink. The app's default tint used to be the brand red,
    /// so the Connection problem sheet's toolbar and the session Dashboard's close were red. The Connection problem
    /// sheet now closes from its glass button and keeps its fix at the bottom, so its bar holds Close only.
    func testSheetToolbarButtonsUseNeutralInk() throws {
        let target = ScreenshotTarget(initialTab: "chat", initialDestination: "chat", name: "neutral-tint")
        let sheets = [
            ("connection-problem", "Connection problem", "Close"),
            ("session-dashboard", "Dashboard", "SessionDashboard.Close"),
        ]
        for appearance in ["light", "dark"] {
            for (fixture, title, close) in sheets {
                self.launchApp(for: target, appearance: appearance, additionalArguments: [
                    "--openclaw-root-sheet-fixture", fixture,
                ])
                let app = try XCTUnwrap(self.app)
                let bar = app.navigationBars[title]
                XCTAssertTrue(bar.waitForExistence(timeout: 8), "The \(title) sheet did not open")
                XCTAssertTrue(bar.buttons[close].waitForExistence(timeout: 3))
                self.attachScreenshot(named: "\(fixture)-\(appearance)")
                let buttons = bar.buttons.allElementsBoundByIndex.filter(\.isHittable)
                if fixture == "connection-problem" {
                    XCTAssertEqual(buttons.count, 1, "Expected Close only; the fix floats at the bottom")
                }
                for button in buttons {
                    let red = try Self.redPixelCount(in: button.screenshot().image)
                    XCTAssertLessThan(red, 3, "\(title) › \(button.label) is red in \(appearance)")
                }
            }
        }
    }

    /// Pixels whose red channel leads both others by a wide margin: red text or fill, not gray antialiasing.
    static func redPixelCount(in image: UIImage) throws -> Int {
        let cgImage = try XCTUnwrap(image.cgImage)
        let width = cgImage.width, height = cgImage.height
        var pixels = [UInt8](repeating: 0, count: width * height * 4)
        try pixels.withUnsafeMutableBytes { bytes in
            let context = try XCTUnwrap(CGContext(
                data: bytes.baseAddress,
                width: width,
                height: height,
                bitsPerComponent: 8,
                bytesPerRow: width * 4,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
            context.draw(cgImage, in: CGRect(x: 0, y: 0, width: width, height: height))
        }
        return stride(from: 0, to: pixels.count, by: 4).count { offset in
            let other = max(pixels[offset + 1], pixels[offset + 2])
            return Int(pixels[offset]) - Int(other) > 45
        }
    }
}
