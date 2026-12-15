#if DEBUG
import OpenClawChatUI
import UIKit

enum SinglePhotoFixture: String {
    case portrait, landscape

    static var current: Self? {
        let args = ProcessInfo.processInfo.arguments
        guard let index = args.firstIndex(of: "--openclaw-single-photo-fixture"), args.indices.contains(index + 1)
        else { return nil }
        return Self(rawValue: args[index + 1])
    }

    private var inbound: String {
        "media://inbound/print-" + self.rawValue
    }

    private var managed: String {
        "artifact_managed_image_print-" + self.rawValue
    }

    var messages: [OpenClawChatMessage] {
        let time = Date().timeIntervalSince1970 * 1000
        return [
            .init(
                role: "user",
                content: [
                    .init(
                        type: "image",
                        mimeType: "image/png",
                        fileName: "Print.png",
                        url: self.inbound,
                        alt: "Your print"),
                    .init(type: "text", text: "Did you get this?"),
                ],
                timestamp: time - 1000),
            .init(
                role: "assistant",
                content: [
                    .init(type: "text", text: "Yes. Here’s the print."),
                    .init(type: "image", mimeType: "image/png", artifactId: self.managed, alt: "Returned print"),
                ],
                timestamp: time),
        ]
    }

    func image(id: String) -> OpenClawChatMediaData? {
        guard id == self.inbound || id == self.managed else { return nil }
        let size = self == .portrait ? CGSize(width: 160, height: 256) : CGSize(width: 256, height: 144)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let bytes = UIGraphicsImageRenderer(size: size, format: format).pngData { renderer in
            let ctx = renderer.cgContext
            ctx.scaleBy(x: size.width, y: size.height)
            ctx.setFillColor(CGColor(red: 0.29, green: 0.53, blue: 0.63, alpha: 1))
            ctx.fill(CGRect(x: 0, y: 0, width: 1, height: 1))
            ctx.setFillColor(CGColor(gray: 0.96, alpha: 1))
            ctx.fillEllipse(in: CGRect(x: 0.6, y: 0.17, width: 0.22, height: 0.22 * size.width / size.height))
            ctx.setFillColor(CGColor(red: 0.16, green: 0.33, blue: 0.37, alpha: 1))
            ctx.move(to: CGPoint(x: 0, y: 0.76))
            ctx.addLine(to: CGPoint(x: 0.32, y: 0.51))
            ctx.addLine(to: CGPoint(x: 1, y: 0.91))
            ctx.addLine(to: CGPoint(x: 1, y: 1))
            ctx.addLine(to: CGPoint(x: 0, y: 1))
            ctx.fillPath()
        }
        return .init(data: bytes, mimeType: "image/png")
    }
}
#endif
