import SwiftUI
import UIKit
import XCTest
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
final class ChatAttachmentUploadTests: XCTestCase {
    func testUploadIndicatorsStayWithPhotoCornerAndFileGlyph() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive })
        let previous = scene.keyWindow
        let model = OpenClawChatViewModel(
            sessionKey: "main", transport: LocalFixtureChatTransport(fixture: .appleReviewDemo))
        let photo = OpenClawChatMessageContent.sentAttachment(
            type: "image", mimeType: "image/png", fileName: "lake.png", data: Self.landscape(), durationSeconds: nil)
        let id = try XCTUnwrap(ChatUserImageSource.pageID(photo))
        let message = OpenClawChatMessage(
            role: "user",
            content: [
                photo,
                .sentAttachment(
                    type: "file",
                    mimeType: "application/pdf",
                    fileName: "Release checklist.pdf",
                    data: Data(repeating: 0, count: 48000),
                    durationSeconds: nil),
                .init(type: "text", text: "Here’s the new layout."),
            ],
            timestamp: nil)
        model.optimisticSendMessageID = message.id
        model.replaceMessages([message])
        let window = UIWindow(windowScene: scene)
        window.overrideUserInterfaceStyle = .light
        window.rootViewController = UIHostingController(rootView: OpenClawChatView(
            viewModel: model, loadsOnAppear: false, showsAssistantAvatars: false))
        window.makeKeyAndVisible()
        defer {
            model.detachTransport()
            window.isHidden = true
            previous?.makeKey()
        }
        let ready = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            MainActor.assumeIsolated { ChatImageViewerSources.view(for: id)?.image != nil }
        }, object: nil)
        await self.fulfillment(of: [ready], timeout: 5)
        let source = try XCTUnwrap(ChatImageViewerSources.view(for: id))
        let frame = source.convert(source.bounds, to: window)
        try await self.attach(window, "upload")
        let indicators = Self.indicators(in: window).map { $0.convert($0.bounds, to: window) }
        XCTAssertEqual(indicators.count, 2, "One per attachment and none in the composer")
        XCTAssertTrue(indicators
            .contains { $0.midX < frame.minX + 32 && $0.midY > frame.maxY - 32 && frame.contains($0) })
        XCTAssertTrue(indicators.contains { $0.midX < frame.midX && $0.midY > frame.maxY })
        window.overrideUserInterfaceStyle = .dark
        try await self.attach(window, "dark")
        window.overrideUserInterfaceStyle = .light
        model.optimisticSendMessageID = nil
        try await self.attach(window, "confirmed")
        XCTAssertTrue(Self.indicators(in: window).isEmpty)
    }

    private static func indicators(in view: UIView) -> [UIActivityIndicatorView] {
        if let spinner = view as? UIActivityIndicatorView, spinner.isAnimating { return [spinner] }
        return view.subviews.flatMap { self.indicators(in: $0) }
    }

    private func attach(_ window: UIWindow, _ name: String) async throws {
        try await Task.sleep(for: .milliseconds(650))
        let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        let attachment = XCTAttachment(image: image)
        attachment.name = name
        attachment.lifetime = .keepAlways
        self.add(attachment)
    }

    private static func landscape() -> Data {
        let size = CGSize(width: 220, height: 280)
        return UIGraphicsImageRenderer(size: size).pngData { context in
            UIColor(red: 0.27, green: 0.54, blue: 0.76, alpha: 1).setFill()
            context.fill(CGRect(origin: .zero, size: size))
            UIColor.systemYellow.setFill()
            context.cgContext.fillEllipse(in: CGRect(x: 128, y: 46, width: 50, height: 50))
            for index in 0...2 {
                UIColor(hue: 0.49, saturation: 0.6, brightness: 0.52 - CGFloat(index) * 0.14, alpha: 1).setFill()
                let x = index.isMultiple(of: 2) ? -165.0 : 16.0
                context.cgContext.fillEllipse(in: CGRect(x: x, y: 124 + 42 * CGFloat(index), width: 370, height: 340))
            }
        }
    }
}
