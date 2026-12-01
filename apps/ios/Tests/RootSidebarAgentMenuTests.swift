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
        app.gatewayAgents = [AgentSummary(id: "main", name: "Main"), AgentSummary(id: "research", name: "Research")]
        app.selectedAgentId = "main"
        app.loadedAgentAvatarRequest = app.agentAvatarRequest
        func portrait(_ color: UIColor) -> UIImage {
            UIGraphicsImageRenderer(size: CGSize(width: 24, height: 24)).image { context in
                color.setFill()
                context.fill(CGRect(x: 0, y: 0, width: 24, height: 24))
            }
        }
        app.agentAvatarImages = ["main": portrait(.red), "research": portrait(.green)]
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
        func settle() async throws {
            host.view.layoutIfNeeded()
            CATransaction.flush()
            try await Task.sleep(for: .milliseconds(100))
        }
        try await settle()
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
        let deadline = ContinuousClock.now + .seconds(3)
        while rows().isEmpty, ContinuousClock.now < deadline {
            try await settle()
        }
        func row(_ name: String) throws -> UIAction {
            let visible = rows()
            return try XCTUnwrap(visible.first { $0.title == name }, "Visible menu rows: \(visible.map(\.title))")
        }
        let first = try row("Main")
        XCTAssertEqual(first.state, .on)
        let initial = try XCTUnwrap(first.image)
        let session = OpenClawChatSessionEntry(
            key: "agent:main:draft",
            kind: "direct",
            sessionId: "draft",
            label: "Draft")
        roster.applyRoster(.init(sessions: [session], isCached: false))
        try await settle()
        XCTAssertTrue(try row("Main").image === initial, "Session changes must not replace the open menu's portrait")
        app.agentAvatarImages["main"] = portrait(.blue)
        try await settle()
        let updated = try XCTUnwrap(try row("Main").image)
        XCTAssertNotEqual(updated.pngData(), initial.pngData(), "A genuine avatar change must reach the presented row")
        app.setSelectedAgentId("research")
        try await settle()
        XCTAssertEqual(try row("Research").state, .on)
        XCTAssertEqual(try row("Main").state, .off)
    }
}
