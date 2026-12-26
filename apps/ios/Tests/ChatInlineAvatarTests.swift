import OpenClawKit
import OpenClawProtocol
import SwiftUI
import UIKit
import XCTest
@testable import OpenClaw
@testable import OpenClawChatUI

/// Hosts the real chat tab at iPad width and reads the avatar column beside the transcript.
@MainActor
final class ChatInlineAvatarTests: XCTestCase {
    private enum Reply: CaseIterable {
        case typing
        case streaming
        case completed
    }

    func testRepliesShowTheConfiguredPortraitAndFollowItsChanges() async throws {
        for reply in Reply.allCases {
            try await self.checkPortrait(beside: reply)
        }
    }

    private func checkPortrait(beside reply: Reply) async throws {
        let app = NodeAppModel()
        app.enterScreenshotFixtureMode()
        app.chatPresentation.sync(appModel: app)
        let model = try XCTUnwrap(app.chatPresentation.viewModel)
        defer {
            model.detachTransport()
            app.disconnectGateway()
        }
        let loaded = ContinuousClock.now.advanced(by: .seconds(5))
        while model.isLoading || model.messages.isEmpty, ContinuousClock.now < loaded {
            try await Task.sleep(for: .milliseconds(20))
        }
        var messages = [OpenClawChatMessage(
            role: "user", content: [.init(type: "text", text: "Check the route.")], timestamp: nil)]
        if reply == .completed {
            messages.append(OpenClawChatMessage(
                role: "assistant", content: [.init(type: "text", text: "The route is open.")], timestamp: nil))
        }
        model.replaceMessages(messages)
        if reply != .completed {
            model.adoptRun(runId: "route", bufferedText: reply == .streaming ? "The route is" : "")
            model.flushPendingStreamingAssistantDisplay()
        }

        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive })
        let previousKeyWindow = scene.keyWindow
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView: NavigationStack {
            ChatProTab(headerSidebarAction: nil, startFirstGatewaySetup: nil)
        }
        .environment(app)
        .environment(AppAppearanceModel())
        .environment(app.voiceWake)
        .environment(GatewayConnectionController(appModel: app, startDiscovery: false))
        .environment(\.horizontalSizeClass, .regular)
        .transaction { $0.disablesAnimations = true })
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            window.rootViewController = nil
            previousKeyWindow?.makeKey()
        }

        // The portrait arrives after the chat is on screen, changes while an attachment pins the chat,
        // and is then removed.
        for color in [UIColor.magenta, .green] {
            if color == .green { model.beginAttachmentStaging() }
            XCTAssertEqual(model.isAttachmentOwnerPinned, color == .green)
            try await self.setPortrait(color, in: app)
            let shown = try await self.waitForColumn(in: window) { $0.contains(color) }
            XCTAssertTrue(shown, "\(reply): the avatar column shows the \(color.accessibilityName) portrait")
        }
        model.endAttachmentStaging()
        try await self.setPortrait(nil, in: app)
        let removed = try await self.waitForColumn(in: window) { !$0.contains(.green) && !$0.contains(.magenta) }
        XCTAssertTrue(removed, "\(reply): the avatar column returns to the fallback badge")
    }

    private func setPortrait(_ color: UIColor?, in app: NodeAppModel) async throws {
        var identity = ["emoji": AnyCodable("🦞")]
        if let color {
            let png = UIGraphicsImageRenderer(size: CGSize(width: 24, height: 24)).pngData { context in
                color.setFill()
                context.fill(CGRect(x: 0, y: 0, width: 24, height: 24))
            }
            identity["avatarUrl"] = AnyCodable("data:image/png;base64," + png.base64EncodedString())
        }
        app.gatewayAgents = [AgentSummary(id: "main", name: "Portrait", identity: identity)]
        await app.refreshAgentAvatars(app.agentAvatarRequest)
    }

    private func waitForColumn(in window: UIWindow, _ matches: (AvatarColumn) -> Bool) async throws -> Bool {
        let deadline = ContinuousClock.now.advanced(by: .seconds(3))
        repeat {
            window.layoutIfNeeded()
            if try matches(AvatarColumn(window)) { return true }
            try await Task.sleep(for: .milliseconds(50))
        } while ContinuousClock.now < deadline
        return false
    }
}

/// The pixels below the header, whose own portrait must not count.
@MainActor
private struct AvatarColumn {
    private var pixels: [UInt8]

    init(_ window: UIWindow) throws {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.preferredRange = .standard
        let image = UIGraphicsImageRenderer(bounds: window.bounds, format: format).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        let top = window.safeAreaInsets.top + 70
        let source = try XCTUnwrap(image.cgImage?.cropping(to: CGRect(
            x: 0, y: top, width: window.bounds.width, height: window.bounds.height - top)))
        var pixels = [UInt8](repeating: 0, count: source.width * source.height * 4)
        let drawn = pixels.withUnsafeMutableBytes { bytes in
            CGContext(
                data: bytes.baseAddress,
                width: source.width,
                height: source.height,
                bitsPerComponent: 8,
                bytesPerRow: source.width * 4,
                space: CGColorSpace(name: CGColorSpace.sRGB)!,
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
                .map { $0.draw(source, in: CGRect(x: 0, y: 0, width: source.width, height: source.height)) }
        }
        _ = try XCTUnwrap(drawn)
        self.pixels = pixels
    }

    /// A 28-point avatar covers about 600 points; a stray tinted glyph does not.
    func contains(_ color: UIColor) -> Bool {
        var red: CGFloat = 0, green: CGFloat = 0, blue: CGFloat = 0
        color.getRed(&red, green: &green, blue: &blue, alpha: nil)
        let target = [red, green, blue].map { Int($0 * 255) }
        let count = stride(from: 0, to: self.pixels.count, by: 4).count { offset in
            (0..<3).allSatisfy { abs(Int(self.pixels[offset + $0]) - target[$0]) < 40 }
        }
        return count > 300
    }
}
