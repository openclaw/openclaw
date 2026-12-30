import OpenClawChatUI
import OpenClawProtocol
import SwiftUI
import Testing
import UIKit
@testable import OpenClaw

@MainActor
struct RootSidebarStabilityTests {
    @Test func `roster insertion above viewport preserves the visible rows`() async {
        let appModel = NodeAppModel()
        let gatewayController = GatewayConnectionController(appModel: appModel, startDiscovery: false)
        let model = RootSidebarModel()
        // 40 pinned rows, then 23 recent rows of which the sidebar shows the newest 15.
        func row(_ index: Int) -> OpenClawChatSessionEntry {
            OpenClawChatSessionEntry(
                key: "agent:main:work-\(index)",
                kind: "direct",
                updatedAt: Double(index),
                sessionId: "work-\(index)",
                label: "Work \(index)")
        }
        var sessions = (0..<63).map(row)
        // The first three personal pins are missing from the initial roster. Its next page supplies them.
        let pinnedOrder = Array(63..<66) + Array(0..<40)
        appModel.personalSidebarPins = IOSSidebarPins(entries: pinnedOrder.map { "session:agent:main:work-\($0)" })
        model.testRosterLoad = { ChatSessionRosterSnapshot(sessions: sessions, isCached: false) }
        await model.refreshSessions(appModel: appModel)
        let root = RootSidebar(
            model: model,
            selectedDestination: .chat,
            isSidebarVisible: true,
            selectDestination: { _ in },
            selectSession: { _ in },
            openPagesEditor: {},
            openSearch: {})
            .environment(appModel)
            .environment(gatewayController)
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 340, height: 700))
        let host = UIHostingController(rootView: root)
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        await Self.settle(host.view)
        guard let scroll = Self.scrollView(in: host.view) else {
            Issue.record("Sidebar scroll view not mounted")
            return
        }
        scroll.setContentOffset(CGPoint(x: 0, y: 400), animated: false)
        await Self.settle(host.view)
        let oldOffset = scroll.contentOffset.y
        sessions.append(contentsOf: (63..<66).map(row))
        await model.refreshSessions(appModel: appModel)
        await Self.settle(host.view)
        // This fixture inserts three 44-point rows with 4-point stack spacing.
        // Lazy contentSize is an estimate, not a valid insertion-height oracle.
        let insertedRowHeight: CGFloat = 3 * (44 + 4)
        #expect(
            abs(scroll.contentOffset.y - oldOffset - insertedRowHeight) < 2,
            "The scroll offset must compensate for the three inserted rows")

        // The recent list is capped, so rows arriving above push rows out below; compensation must stop at the end.
        scroll.setContentOffset(CGPoint(x: 0, y: Self.maxOffset(scroll)), animated: false)
        await Self.settle(host.view)
        sessions.append(contentsOf: (66..<69).map(row))
        await model.refreshSessions(appModel: appModel)
        await Self.settle(host.view)
        #expect(scroll.contentOffset.y <= Self.maxOffset(scroll) + 1, "Compensation must stop at the end of the list")
    }

    @Test func `anchor compensation uses old geometry beyond the viewport`() async {
        let anchor = RootSidebarScrollAnchor()
        let scroll = UIScrollView(frame: CGRect(x: 0, y: 0, width: 320, height: 60))
        scroll.contentInsetAdjustmentBehavior = .never
        scroll.contentSize = CGSize(width: 320, height: 500)
        anchor.scrollView = scroll
        anchor.moved("partial", to: 90)
        anchor.moved("below", to: 180)
        await Self.settle(scroll)

        scroll.contentOffset.y = 100
        anchor.moved("partial", to: 95)
        anchor.moved("below", to: 200)
        await Self.settle(scroll)
        #expect(scroll.contentOffset.y == 120)

        anchor.moved("below", to: 230)
        anchor.forget("below")
        await Self.settle(scroll)
        #expect(scroll.contentOffset.y == 120)
    }

    private static func maxOffset(_ scroll: UIScrollView) -> CGFloat {
        max(0, scroll.contentSize.height + scroll.adjustedContentInset.bottom - scroll.bounds.height)
    }

    private static func settle(_ view: UIView) async {
        for _ in 0..<20 {
            view.setNeedsLayout()
            view.layoutIfNeeded()
            await Task.yield()
        }
    }

    private static func scrollView(in view: UIView) -> UIScrollView? {
        if let scroll = view as? UIScrollView { return scroll }
        return view.subviews.lazy.compactMap { self.scrollView(in: $0) }.first
    }
}
