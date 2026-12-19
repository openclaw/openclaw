import OpenClawChatUI
import OpenClawProtocol
import SwiftUI
import UIKit
import XCTest
@testable import OpenClaw

@MainActor
final class RootSidebarAgentMenuTests: XCTestCase {
    func testSessionActivityKeepsMenuPortraitsButAvatarChangesReplaceThem() async throws {
        let app = NodeAppModel()
        app.gatewayDefaultAgentId = "excluded"
        app.gatewayAgents = [
            AgentSummary(id: "main", name: "Main"),
            AgentSummary(id: "research", name: "Research"),
            AgentSummary(id: "review", name: "Review"),
        ]
        app.loadedAgentAvatarRequest = app.agentAvatarRequest
        func portrait(_ color: UIColor) -> UIImage {
            UIGraphicsImageRenderer(size: CGSize(width: 24, height: 24)).image { context in
                color.setFill()
                context.fill(CGRect(x: 0, y: 0, width: 24, height: 24))
            }
        }
        func cacheMainPortrait(_ image: UIImage) {
            app.cachedAgentIdentitiesMemo = IOSCachedAgentIdentities(ownerID: app.chatViewModelOwnerID, agents: [
                .init(
                    agentID: "main",
                    rosterName: "Main",
                    identityName: nil,
                    emoji: nil,
                    isDefault: false,
                    avatar: image.pngData()),
            ])
        }
        let replacement = portrait(.blue)
        cacheMainPortrait(portrait(.red))
        app.agentAvatarImages = ["research": replacement]
        let roster = RootSidebarModel()
        let sidebar = RootSidebar(
            model: roster,
            selectedDestination: .chat,
            isSidebarVisible: true,
            selectDestination: { _ in },
            selectSession: { _ in },
            openPagesEditor: {},
            openSearch: {})
            .environment(app)
            .environment(GatewayConnectionController(appModel: app, startDiscovery: false))
        let host = UIHostingController(rootView: sidebar)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previousWindow = scene.keyWindow
        let window = UIWindow(windowScene: scene)
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            window.rootViewController = nil
            previousWindow?.makeKey()
        }
        host.view.layoutIfNeeded()
        CATransaction.flush()
        func controls(in view: UIView) -> [UIControl] {
            (view as? UIControl).map { [$0] } ?? view.subviews.flatMap { controls(in: $0) }
        }
        let menuControls = controls(in: host.view)
        let picker = try XCTUnwrap(
            menuControls.first { $0.showsMenuAsPrimaryAction },
            "Menu controls: \(menuControls.map { String(describing: type(of: $0)) })")
        let interaction = try XCTUnwrap(picker.contextMenuInteraction)
        picker.performPrimaryAction()
        defer { interaction.dismissMenu() }
        func actions(_ menu: UIMenu) -> [UIAction] {
            menu.children.flatMap { element -> [UIAction] in
                if let action = element as? UIAction { return [action] }
                if let submenu = element as? UIMenu { return actions(submenu) }
                return []
            }
        }
        func rows() -> [UIAction] {
            var visible: [UIAction] = []
            interaction.updateVisibleMenu { menu in
                visible += actions(menu)
                return menu
            }
            return visible
        }
        func row(_ name: String) -> UIAction? {
            rows().first { $0.title == name }
        }
        func waitUntil(_ description: String, _ ready: () -> Bool) async throws {
            let deadline = ContinuousClock.now + .seconds(3)
            while !ready(), ContinuousClock.now < deadline {
                try await Task.sleep(for: .milliseconds(10))
            }
            XCTAssertTrue(ready(), description)
        }
        try await waitUntil("Both native menu portraits are visible") {
            row("Main")?.image != nil && row("Research")?.image != nil
        }
        XCTAssertEqual(row("Main")?.state, .on)
        let initial = try XCTUnwrap(row("Main")?.image?.pngData())
        let blue = try XCTUnwrap(row("Research")?.image?.pngData())
        XCTAssertNotEqual(initial, blue)

        // A real update first: the open menu must be consuming model changes, not just presenting its initial state.
        app.agentAvatarImages["research"] = portrait(.green)
        try await waitUntil("The presented research portrait changed") {
            guard let rendered = row("Research")?.image?.pngData() else { return false }
            return rendered != blue
        }
        // The fallback memo is not observable. Blue will be visible only if the menu asks for a new raster.
        // UIKit can copy the menu actions, so the address of a returned UIImage is not a rendering receipt.
        cacheMainPortrait(replacement)
        XCTAssertEqual(row("Main")?.image?.pngData(), initial)
        let session = OpenClawChatSessionEntry(
            key: "agent:main:draft", kind: "direct", sessionId: "draft", label: "Draft")
        await withCheckedContinuation { continuation in
            withAnimation(nil, completionCriteria: .removed) {
                roster.applyRoster(.init(sessions: [session], isCached: false))
            } completion: {
                continuation.resume()
            }
        }
        _ = window.snapshotView(afterScreenUpdates: true)
        XCTAssertEqual(roster.sessions.map(\.key), [session.key])
        XCTAssertEqual(row("Main")?.image?.pngData(), initial, "A session update must not rerender the agent menu")

        // Publishing the same blue portrait through the live source must update that very row.
        app.agentAvatarImages["main"] = replacement
        try await waitUntil("The presented main portrait turned blue") { row("Main")?.image?.pngData() == blue }
        app.setSelectedAgentId("research")
        try await waitUntil("The selected mark moved") { row("Research")?.state == .on && row("Main")?.state == .off }
    }
}
