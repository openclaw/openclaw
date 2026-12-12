import OpenClawKit
import Testing
import UIKit

@MainActor
struct ShareComposeViewTests {
    @Test func `keeps recipient identity consistent when the portrait changes`() throws {
        let view = ShareComposeView(frame: CGRect(x: 0, y: 0, width: 390, height: 844))
        let title = try #require(view.subviews.compactMap { $0 as? UIStackView }.first {
            $0.arrangedSubviews.last is UILabel
        })
        let holder = try #require(title.arrangedSubviews.first)
        let avatar = try #require(holder.subviews.compactMap { $0 as? UIImageView }.first)
        let badge = try #require(holder.subviews.compactMap { $0 as? UILabel }.first)
        let name = try #require(title.arrangedSubviews.last as? UILabel)
        let draft = try #require(self.descendants(of: view).compactMap { $0 as? UITextView }.first)
        let placeholder = try #require(draft.subviews.compactMap { $0 as? UILabel }.first)
        let image = UIGraphicsImageRenderer(size: CGSize(width: 96, height: 96)).image { context in
            context.cgContext.setFillColor(red: 0, green: 0, blue: 1, alpha: 1)
            context.fill(CGRect(x: 0, y: 0, width: 96, height: 96))
        }
        let data = try #require(image.pngData())

        view.setRecipient(.avatar(name: "Atlas", image: data))
        let displayed = try #require(avatar.image?.cgImage)
        var pixel = [UInt8](repeating: 0, count: 4)
        try pixel.withUnsafeMutableBytes { bytes in
            let bitmap = try #require(CGContext(
                data: bytes.baseAddress,
                width: 1,
                height: 1,
                bitsPerComponent: 8,
                bytesPerRow: 4,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
            bitmap.draw(displayed, in: CGRect(x: 0, y: 0, width: 1, height: 1))
        }
        #expect(pixel == [0, 0, 255, 255])
        #expect(avatar.layer.cornerRadius == 14)
        #expect(avatar.layer.borderWidth == 0)
        #expect(badge.isHidden)
        #expect(name.text == "Atlas")
        #expect(placeholder.text == "Message Atlas")
        #expect(draft.accessibilityHint == "Message Atlas")

        view.setRecipient(.badge(name: "Harbor", text: "H"))
        #expect(avatar.image == nil)
        #expect(avatar.layer.cornerRadius == 14)
        #expect(avatar.layer.borderWidth == 1)
        #expect(!badge.isHidden)
        #expect(badge.text == "H")
        #expect(name.text == "Harbor")
        #expect(placeholder.text == "Message Harbor")
        #expect(draft.accessibilityHint == "Message Harbor")

        let recent = ShareRecentDestinations(
            gatewayStableID: "test-gateway",
            homeSessionKey: "agent:atlas:main",
            agentID: "atlas",
            agentName: "Atlas",
            agentAvatar: data,
            agentBadge: "A",
            sessions: [])
        view.setRecipient(ShareRecipientLook.resolve(
            contactName: "Atlas",
            contactAvatar: Data([0, 1, 2]),
            recent: recent))
        #expect(avatar.layer.cornerRadius == 6.5)
        #expect(avatar.layer.borderWidth == 0.5)
        #expect(badge.isHidden)
        #expect(name.text == "OpenClaw")
        #expect(placeholder.text == "Message OpenClaw")
        #expect(draft.accessibilityHint == "Message OpenClaw")

        view.setRecipient(.app)
        #expect(avatar.layer.cornerRadius == 6.5)
        #expect(avatar.layer.borderWidth == 0.5)
        #expect(badge.isHidden)
        #expect(name.text == "OpenClaw")
        #expect(placeholder.text == "Message OpenClaw")
        #expect(draft.accessibilityHint == "Message OpenClaw")
    }

    private func descendants(of view: UIView) -> [UIView] {
        view.subviews.flatMap { [$0] + self.descendants(of: $0) }
    }
}
