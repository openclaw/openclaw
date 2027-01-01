import Observation
import OpenClawKit
import SwiftUI
import XCTest
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
final class ChatPanelStageTests: XCTestCase {
    func testStagePresentsTheModelSheetInsteadOfTheChat() async throws {
        let model = Self.model()
        let replacement = Self.model()
        defer {
            model.detachTransport()
            replacement.detachTransport()
        }
        let page = CardPage(model: model)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive })
        let previous = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView: StagedCard(page: page))
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            window.rootViewController = nil
            previous?.makeKeyAndVisible()
        }
        window.layoutIfNeeded()
        try await Self.wait { page.panels != nil }
        let panels = try XCTUnwrap(page.panels)

        panels.openAccounts()
        try await Task.sleep(for: .seconds(1))
        XCTAssertNil(window.topSheet)

        page.showsStage = true
        try await Self.wait { window.topSheet?.isBeingPresented == false }
        panels.dismiss()
        try await Self.wait { window.topSheet == nil }

        panels.toggle(.model, composerFocused: false)
        try await Self.wait { window.topSheet?.isBeingPresented == false }
        page.model = replacement
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(panels.panel, .model)
        replacement.syncSession(to: "other")
        try await Self.wait { window.topSheet == nil }

        panels.toggle(.model, composerFocused: false)
        try await Self.wait { window.topSheet?.isBeingPresented == false }
        page.showsChat = false
        try await Self.wait { window.topSheet == nil }
        XCTAssertNil(panels.panel)
    }

    private static func model() -> OpenClawChatViewModel {
        OpenClawChatViewModel(
            sessionKey: "main",
            transport: LocalFixtureChatTransport(fixture: .appScreenshots),
            activeAgentId: "main",
            sessionRoutingContract: "per-sender|main|main")
    }

    private static func wait(_ condition: () -> Bool) async throws {
        for _ in 0..<500 where !condition() {
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTAssertTrue(condition())
    }
}

@MainActor
@Observable
private final class CardPage {
    var model: OpenClawChatViewModel
    var showsStage = false
    var showsChat = true
    @ObservationIgnored var panels: ChatComposerPanelController?

    init(model: OpenClawChatViewModel) {
        self.model = model
    }
}

private struct StagedCard: View {
    let page: CardPage
    @State private var motion = RootSidebarCardMotion()
    @State private var stage = OpenClawChatPanelStage()

    var body: some View {
        RootSidebarCard(
            motion: self.motion,
            content: NavigationStack {
                if self.page.showsChat {
                    PanelReader(page: self.page)
                        .openClawChatComposerPanels(viewModel: self.page.model)
                }
            }
            .environment(\.openClawChatPanelStage, self.stage))
            .background {
                if self.page.showsStage { Color.clear.openClawChatPanelStage(self.stage) }
            }
    }
}

private struct PanelReader: View {
    let page: CardPage
    @Environment(\.openClawChatComposerPanels) private var panels

    var body: some View {
        Text(verbatim: "Chat").onAppear { self.page.panels = self.panels }
    }
}

extension UIWindow {
    fileprivate var topSheet: UIViewController? {
        var controllers = self.rootViewController.map { [$0] } ?? []
        while let controller = controllers.popLast() {
            if let sheet = controller.presentedViewController { return sheet }
            controllers.append(contentsOf: controller.children)
        }
        return nil
    }
}
