import OpenClawChatUI
import SwiftUI
import Testing
import UIKit
@testable import OpenClaw

@MainActor
struct RootSidebarShellInvalidationTests {
    private final class Counter {
        var detail = 0
        var sidebar = 0
    }

    /// Reads environment values, like the chat view.
    private struct Detail: View {
        @Environment(\.scenePhase) private var scenePhase
        @Environment(\.horizontalSizeClass) private var horizontalSizeClass
        let counter: Counter

        var body: some View {
            let _ = self.counter.detail += 1
            Text(verbatim: "detail")
        }
    }

    /// Holds focus and stored state, like the sidebar.
    private struct Sidebar: View {
        @FocusState private var isFocused: Bool
        @AppStorage("RootSidebarShellInvalidationTests.probe") private var stored = ""
        let counter: Counter

        var body: some View {
            let _ = self.counter.sidebar += 1
            Text(verbatim: "sidebar")
        }
    }

    private final class CoverLog {
        var covered: [Bool] = []
        var environment: [Bool] = []
    }

    private struct CoverReader: View {
        @OpenClawChatObscured private var isObscured
        let log: CoverLog

        var body: some View {
            Color.clear.onChange(of: self.isObscured, initial: true) { _, isObscured in
                self.log.covered.append(isObscured)
            }
        }
    }

    private struct EnvironmentProbe: View {
        @Environment(\.openClawChatIsObscured) private var isObscured
        let log: CoverLog

        var body: some View {
            Color.clear.onChange(of: self.isObscured, initial: true) { _, isObscured in
                self.log.environment.append(isObscured)
            }
        }
    }

    private struct Harness: View {
        let presentation: RootSidebarPresentation
        let counter: Counter

        var body: some View {
            RootSidebarShell(
                sidebarWidth: 316,
                isDrawerLayout: true,
                presentation: self.presentation,
                openingRegion: .edge,
                reduceMotion: false,
                animation: nil,
                onShow: {},
                onHide: {},
                sidebar: Sidebar(counter: self.counter),
                detail: Detail(counter: self.counter),
                contentSafeAreaInsets: .init())
        }
    }

    /// A toggle that re-evaluated the shell re-ran the chat, composer and sidebar before
    /// the drawer animation could start (about 115 ms per toggle on an iPhone 16 Pro).
    @Test func `toggling the drawer does not re-evaluate the sidebar or detail`() {
        let counter = Counter()
        let presentation = RootSidebarPresentation(isPresented: false)
        let host = UIHostingController(rootView: Harness(presentation: presentation, counter: counter))
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 402, height: 874))
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }
        host.view.layoutIfNeeded()
        CATransaction.flush()
        let initialDetail = counter.detail
        let initialSidebar = counter.sidebar

        for isPresented in [true, false, true, false] {
            var presentedAtInvalidation: Bool?
            let capturePresentation = { @MainActor in presentedAtInvalidation = presentation.isPresented }
            withObservationTracking {
                _ = presentation.isPresented
            } onChange: {
                MainActor.assumeIsolated { capturePresentation() }
            }
            presentation.isPresented = isPresented
            #expect(presentedAtInvalidation == isPresented)
            host.view.setNeedsLayout()
            host.view.layoutIfNeeded()
            CATransaction.flush()
        }

        #expect(counter.detail == initialDetail)
        #expect(counter.sidebar == initialSidebar)
    }

    @Test func `covering the chat updates its readers without changing the environment`() {
        let log = CoverLog()
        let presentation = RootSidebarPresentation(isPresented: false)
        let host = UIHostingController(rootView: ZStack {
            CoverReader(log: log)
            EnvironmentProbe(log: log)
        }
        .modifier(RootSidebarObscuredEnvironment(
            presentation: presentation, isDrawerLayout: true, isRootCovered: false)))
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 402, height: 874))
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }
        func render() {
            host.view.setNeedsLayout()
            host.view.layoutIfNeeded()
            CATransaction.flush()
            RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        }
        render()
        #expect(log.covered.last == false)

        for isCovered in [true, false, true, false] {
            presentation.isSettledPresented = isCovered
            render()
            #expect(log.covered.last == isCovered)
        }

        #expect(log.environment == [false])
    }

    private final class Positions {
        var leading: [CGFloat] = []
    }

    /// Past the leading edge, iOS swaps the iPhone Duo's vertical bar for a horizontal one and back.
    @Test func `the closing spring keeps the chat card on screen`() async throws {
        let positions = Positions()
        let presentation = RootSidebarPresentation(isPresented: true)
        let host = UIHostingController(rootView: RootSidebarShell(
            sidebarWidth: 316,
            isDrawerLayout: true,
            presentation: presentation,
            openingRegion: .edge,
            reduceMotion: false,
            animation: .spring(response: 0.35, dampingFraction: 0.86),
            onShow: {},
            onHide: {},
            sidebar: Color.clear,
            detail: Color.clear.onGeometryChange(for: CGFloat.self) { geometry in
                geometry.frame(in: .global).minX
            } action: { positions.leading.append($0) },
            contentSafeAreaInsets: .init()))
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 402, height: 874))
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }
        host.view.layoutIfNeeded()
        try await Task.sleep(for: .milliseconds(100))
        // Beside the iPhone Duo's vertical bar, the covered card keeps a sliver under the bar.
        #expect(try (316 - RootSideRail.coveredCardOverlap...316).contains(#require(positions.leading.last)))

        presentation.isPresented = false
        try await Task.sleep(for: .milliseconds(120))
        #expect(presentation.isSettledPresented)
        try await Task.sleep(for: .seconds(1))
        #expect(!presentation.isSettledPresented)

        #expect(positions.leading.contains { $0 > 0 && $0 < 316 })
        #expect(try abs(#require(positions.leading.last)) < 0.1)
        #expect(positions.leading.allSatisfy { $0 >= 0 })
    }

    /// Hosts the reveal control in a destination toolbar, like the chat screen.
    private struct ToolbarDestination: View {
        let presentation: RootSidebarPresentation
        let counter: Counter

        var body: some View {
            let _ = self.counter.detail += 1
            NavigationStack {
                Text(verbatim: "destination")
                    .toolbar {
                        OpenClawSidebarToolbarItem(
                            action: OpenClawSidebarHeaderAction(
                                systemName: "line.3.horizontal",
                                accessibilityLabel: .localized("Show Sidebar"),
                                drawerPresentation: self.presentation,
                                action: {}),
                            placement: .topBarLeading)
                    }
            }
        }
    }

    @Test func `hiding the reveal control does not re-evaluate its destination`() {
        let counter = Counter()
        let presentation = RootSidebarPresentation(isPresented: false)
        let host = UIHostingController(rootView: ToolbarDestination(presentation: presentation, counter: counter))
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 402, height: 874))
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }
        host.view.layoutIfNeeded()
        CATransaction.flush()
        let initialDetail = counter.detail

        for isPresented in [true, false, true, false] {
            presentation.isPresented = isPresented
            host.view.setNeedsLayout()
            host.view.layoutIfNeeded()
            CATransaction.flush()
        }

        #expect(counter.detail == initialDetail)
    }
}
