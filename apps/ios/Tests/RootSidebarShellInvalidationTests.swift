import OpenClawKit
import SwiftUI
import Testing
import UIKit
@testable import OpenClaw
@testable import OpenClawChatUI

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

    @Test func `toggling the drawer does not mutate chat pane or mount anchors without a pane`() {
        let presentation = RootSidebarPresentation(isPresented: false)
        presentation.updateLayout(isDrawerLayout: true)
        var mutations = 0
        for isPresented in [true, false, true, false] {
            var changed = false
            withObservationTracking {
                _ = presentation.chatPane.isInset
                _ = presentation.chatPane.animation
            } onChange: {
                MainActor.assumeIsolated { changed = true }
            }
            presentation.isPresented = isPresented
            if changed { mutations += 1 }
        }
        #expect(mutations == 0)
    }

    @Test func `split layout with reduce motion and rotation from open drawer keep chat pane state in sync`() {
        let presentation = RootSidebarPresentation(isPresented: false)
        presentation.updateLayout(isDrawerLayout: false)
        #expect(presentation.chatPane.sidebarWidth == 0)

        presentation.isPresented = true
        #expect(presentation.resizesPage)
        #expect(presentation.chatPane.animation == nil)
        #expect(presentation.chatPane.isInset)

        presentation.isPresented = false
        #expect(presentation.resizesPage)
        #expect(presentation.chatPane.animation == nil)
        #expect(!presentation.chatPane.isInset)

        // Open as drawer, then rotate to split layout with Reduce Motion (pageOffset stays 0).
        presentation.updateLayout(isDrawerLayout: true)
        presentation.isPresented = true
        #expect(!presentation.chatPane.isInset)

        presentation.updateLayout(isDrawerLayout: false)
        presentation.place(isPresented: true)
        #expect(presentation.resizesPage)
        #expect(presentation.chatPane.animation == nil)
        #expect(presentation.chatPane.isInset)

        presentation.isPresented = false
        #expect(!presentation.chatPane.isInset)
    }

    @Test func `changing themes updates the open card shade`() throws {
        let previous = OpenClawAppearanceStore.shared.appearance
        defer { OpenClawAppearanceStore.shared.apply(previous) }
        OpenClawAppearanceStore.shared.apply(.native)
        let host = UIHostingController(rootView: Harness(
            presentation: RootSidebarPresentation(isPresented: true),
            counter: Counter()))
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 402, height: 874))
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }
        Self.settle(host.view)
        let container = try #require(Self.descendant(RootSidebarCardContainerView.self, of: host.view))
        let light = UITraitCollection(userInterfaceStyle: .light)
        let clawCanvas = OpenClawIOSBrand.canvas.resolvedColor(with: light)
        OpenClawAppearanceStore.shared.apply(.resolve(themeID: "dash", definition: nil, fontUI: nil, fontChat: nil))
        Self.settle(host.view)
        let dashCanvas = OpenClawIOSBrand.canvas.resolvedColor(with: light)
        #expect(dashCanvas != clawCanvas)
        #expect(Self.descendant(UIView.self, of: container) {
            $0.backgroundColor?.resolvedColor(with: light) == dashCanvas
        } != nil)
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
        var barEdge: HorizontalEdge?
    }

    private struct PositionReader: View {
        @Environment(\.openClawVerticalToolbarEdge) private var barEdge
        let positions: Positions

        var body: some View {
            Color.clear
                .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).minX } action: {
                    self.positions.leading.append($0)
                }
                .onChange(of: self.barEdge, initial: true) { _, edge in self.positions.barEdge = edge }
        }
    }

    private struct SidebarTarget: UIViewRepresentable {
        final class TouchView: UIView {}

        func makeUIView(context: Context) -> TouchView {
            TouchView()
        }

        func updateUIView(_: TouchView, context: Context) {}
    }

    private struct SlideHarness<Detail: View>: View {
        let presentation: RootSidebarPresentation
        var isDrawer = true
        var slidesPage = false
        var reduceMotion = false
        var isRightToLeft = false
        let detail: Detail

        var body: some View {
            RootSidebarShell(
                sidebarWidth: 316,
                isDrawerLayout: self.isDrawer,
                presentation: self.presentation,
                openingRegion: .edge,
                reduceMotion: self.reduceMotion,
                animation: .spring(response: 0.35, dampingFraction: 0.86),
                slidesPage: self.slidesPage,
                onShow: {},
                onHide: {},
                sidebar: SidebarTarget(),
                detail: self.detail,
                contentSafeAreaInsets: .init())
                .environment(\.layoutDirection, self.isRightToLeft ? .rightToLeft : .leftToRight)
        }
    }

    /// Core Animation runs a slide only in a window on screen; a window without a scene lands it at once.
    private static func present(
        _ host: UIViewController,
        size: CGSize = CGSize(width: 402, height: 874)) throws -> UIWindow
    {
        let scene = try #require(UIApplication.shared.connectedScenes.lazy.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(origin: .zero, size: size)
        window.rootViewController = host
        window.makeKeyAndVisible()
        self.settle(host.view)
        return window
    }

    /// Applies pending SwiftUI updates, including those of the card's own hosting controller.
    static func settle(_ root: UIView) {
        var pending = [root]
        while let view = pending.popLast() {
            view.setNeedsLayout()
            pending += view.subviews
        }
        root.layoutIfNeeded()
        CATransaction.flush()
    }

    static func descendant<Match: UIView>(
        _: Match.Type,
        of root: UIView,
        where isMatch: (Match) -> Bool = { _ in true }) -> Match?
    {
        if let match = root as? Match, isMatch(match) { return match }
        for view in root.subviews {
            if let match = self.descendant(Match.self, of: view, where: isMatch) { return match }
        }
        return nil
    }

    /// Past the edge it rests on, the card uncovers the sidebar on its other side, and iOS swaps the iPhone
    /// Duo's vertical bar for a horizontal one and back.
    @Test(arguments: [0, -800, -3000, -12000] as [CGFloat])
    func `the closing slide never carries the card past its resting edge`(releaseVelocity: CGFloat) {
        let start: CGFloat = 200
        let spring = RootSidebarCardMotion.spring(
            presenting: false,
            distance: -start,
            releaseVelocity: releaseVelocity)
        // Core Animation's spring: unit mass, displacement from the target, velocity relative to the distance.
        var displacement = start
        var velocity = -spring.initialVelocity * start
        var lowest = displacement
        let step: CGFloat = 1 / 4000
        for _ in 0..<8000 {
            velocity += (-spring.stiffness * displacement - spring.damping * velocity) * step
            displacement += velocity * step
            lowest = min(lowest, displacement)
        }
        #expect(lowest > -0.01)
        #expect(abs(displacement) < 0.5)
    }

    /// A card that opens past this uncovers the iPhone Duo's side column. With accessibility text sizes the
    /// drawer is as wide as the open phone.
    @Test(arguments: [2, 150, 308, 943] as [CGFloat], [0, 1800, 12000] as [CGFloat])
    func `the opening slide stays within the overlap beside the side rail`(
        distance: CGFloat,
        releaseVelocity: CGFloat)
    {
        let spring = RootSidebarCardMotion.spring(
            presenting: true,
            distance: distance,
            releaseVelocity: releaseVelocity)
        var displacement = -distance
        var velocity = spring.initialVelocity * distance
        var highest = displacement
        let step: CGFloat = 1 / 4000
        for _ in 0..<8000 {
            velocity += (-spring.stiffness * displacement - spring.damping * velocity) * step
            displacement += velocity * step
            highest = max(highest, displacement)
        }
        #expect(highest < RootSideRail.coveredCardOverlap)
        #expect(abs(displacement) < 0.5)
    }

    /// A slide runs on the card's layer. The detail never lays out per frame, and the drawer settles
    /// only when the card lands.
    @Test(arguments: [false, true])
    func `the drawer slides the card layer and settles when it lands`(isRightToLeft: Bool) async throws {
        let positions = Positions()
        let presentation = RootSidebarPresentation(isPresented: false)
        let host = UIHostingController(rootView: SlideHarness(
            presentation: presentation,
            isRightToLeft: isRightToLeft,
            detail: PositionReader(positions: positions)))
        let window = try Self.present(host)
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }
        let card = try #require(Self.descendant(RootSidebarCardContainerView.self, of: window)?.subviews.last)
        // Beside the iPhone Duo's vertical bar, the covered card keeps a sliver under the bar.
        let open = 316 - RootSideRail.coveredCardOverlap...316
        // The card slides toward that bar in either reading direction; without a bar it follows the reading direction.
        let slidesRight = positions.barEdge.map { ($0 == .leading) == isRightToLeft } ?? !isRightToLeft
        let direction: CGFloat = slidesRight ? 1 : -1

        for isPresented in [true, false] {
            withAnimation(.spring(response: 0.35, dampingFraction: 0.86)) {
                presentation.isPresented = isPresented
            }
            // SwiftUI's own update keeps the transaction's animation; a forced layout pass would not.
            try await Task.sleep(for: .milliseconds(50))
            let offset = card.transform.tx * direction
            #expect(isPresented ? open.contains(offset) : offset == 0)
            let visible = try #require(card.layer.presentation()).affineTransform().tx * direction
            #expect(visible > 0 && visible < open.lowerBound, "\(visible)")
            #expect(presentation.isSettledPresented != isPresented)

            try await Task.sleep(for: .seconds(1))
            #expect((card.layer.animationKeys() ?? []).isEmpty)
            #expect(presentation.isSettledPresented == isPresented)
        }
        let rest = try #require(positions.leading.first)
        #expect(
            positions.leading.allSatisfy { $0 == rest || open.contains(abs($0 - rest)) },
            "\(positions.leading)")
    }

    /// UIKit looks for views where the slide ends, which is not where the card is drawn meanwhile.
    @Test func `a sliding card takes the touches on it and leaves the others to the sidebar`() async throws {
        let presentation = RootSidebarPresentation(isPresented: false)
        let host = UIHostingController(rootView: SlideHarness(
            presentation: presentation,
            detail: NavigationStack { List { Text(verbatim: "Row") } }))
        let window = try Self.present(host)
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }
        let container = try #require(Self.descendant(RootSidebarCardContainerView.self, of: window))
        let card = try #require(container.subviews.last)

        for isPresented in [true, false] {
            // Slows the slide so the touches land inside it on a busy machine.
            window.layer.speed = 0.1
            withAnimation(.spring(response: 0.35, dampingFraction: 0.86)) {
                presentation.isPresented = isPresented
            }
            try await Task.sleep(for: .milliseconds(600))
            let edge = try #require(card.layer.presentation()).affineTransform().tx
            #expect(edge > 20 && edge < 280, "\(edge)")
            #expect(window.hitTest(CGPoint(x: edge + 20, y: 500), with: nil) === container)
            let beside = window.hitTest(CGPoint(x: edge - 10, y: 500), with: nil)
            #expect((beside is SidebarTarget.TouchView) == isPresented)
            #expect(beside !== container)
            window.layer.speed = 1

            try await Task.sleep(for: .seconds(1))
            let settled = container.hitTest(CGPoint(x: 200, y: 500), with: nil)
            #expect(isPresented ? settled == nil : settled != nil && settled !== container)
        }
    }

    @Test(arguments: [false, true])
    func `a page keeps the touches it still covers while a persistent sidebar opens`(slidesPage: Bool) async throws {
        let presentation = RootSidebarPresentation(isPresented: false)
        let host = UIHostingController(rootView: SlideHarness(
            presentation: presentation,
            isDrawer: false,
            slidesPage: slidesPage,
            detail: NavigationStack { List { Text(verbatim: "Row") }.modifier(ChatSlidingPage()) }
                .environment(\.openClawChatPane, presentation.chatPane)))
        let window = try Self.present(host)
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }
        let card = try #require(Self.descendant(RootSidebarCardContainerView.self, of: window))
        let nearSidebarEdge = CGPoint(x: 300, y: 500)

        withAnimation(.spring(response: 0.35, dampingFraction: 0.86)) {
            presentation.isPresented = true
        }
        try await Task.sleep(for: .milliseconds(50))
        #expect(card.hitTest(nearSidebarEdge, with: nil) != nil)
        #expect(!presentation.isSettledPresented)

        try await Task.sleep(for: .seconds(1))
        #expect(card.hitTest(nearSidebarEdge, with: nil) == nil)
        #expect(card.hitTest(CGPoint(x: 340, y: 500), with: nil) != nil)
        #expect(presentation.isSettledPresented)
    }

    /// The slash suggestions and the effort bar are drawn over the chat, apart from the composer they belong to.
    @Test func `an open panel makes the page resize until the toggle after it closes`() async throws {
        let presentation = RootSidebarPresentation(isPresented: false)
        let panel = PanelState()
        let host = UIHostingController(rootView: SlideHarness(
            presentation: presentation,
            isDrawer: false,
            slidesPage: true,
            detail: NavigationStack { PanelDetail(panel: panel) }
                .environment(\.openClawChatPane, presentation.chatPane)))
        let window = try Self.present(host, size: CGSize(width: 900, height: 1000))
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }
        let page = try #require(Self.descendant(RootSidebarCardContainerView.self, of: window)?.content)

        for (isOpen, isPresented) in [(false, true), (true, false), (true, true), (false, false)] {
            panel.isOpen = isOpen
            try await Task.sleep(for: .milliseconds(100))
            #expect(presentation.chatPane.canSlide == !isOpen)
            panel.widths = []
            withAnimation(.spring(response: 0.35, dampingFraction: 0.86)) { presentation.isPresented = isPresented }
            try await Task.sleep(for: .milliseconds(60))
            #expect((page.layer.animationKeys() ?? []).isEmpty == isOpen)
            #expect(presentation.isSettledPresented != isPresented)
            try await Task.sleep(for: .seconds(1))
            #expect(isOpen ? panel.widths.count > 2 : panel.widths.count == 1, "\(panel.widths)")
            #expect(presentation.isSettledPresented == isPresented)
        }

        // Turning back a resize after its panel closed goes on from the width it had reached.
        panel.isOpen = true
        try await Task.sleep(for: .milliseconds(100))
        withAnimation(.spring(response: 0.35, dampingFraction: 0.86)) { presentation.isPresented = true }
        try await Task.sleep(for: .milliseconds(100))
        panel.isOpen = false
        try await Task.sleep(for: .milliseconds(30))
        #expect(presentation.chatPane.canSlide)
        let reached = try #require(panel.widths.last)
        panel.widths = []
        withAnimation(.spring(response: 0.35, dampingFraction: 0.86)) { presentation.isPresented = false }
        try await Task.sleep(for: .seconds(1))
        let steps = zip([reached] + panel.widths, panel.widths).map { abs($0 - $1) }
        #expect(steps.count > 2 && steps.allSatisfy { $0 < 120 }, "\(reached) \(panel.widths)")
        #expect(!presentation.isSettledPresented)

        // A panel counts until it has left the screen: a page that closes beside the chat resizes it meanwhile.
        panel.isOpen = true
        try await Task.sleep(for: .milliseconds(100))
        withAnimation(.linear(duration: 0.4)) { panel.isOpen = false }
        try await Task.sleep(for: .milliseconds(100))
        #expect(!presentation.chatPane.canSlide)
        try await Task.sleep(for: .milliseconds(600))
        #expect(presentation.chatPane.canSlide)

        // A page that is still loading its chat resizes too.
        panel.isLoaded = false
        try await Task.sleep(for: .milliseconds(100))
        for isPresented in [true, false] {
            panel.widths = []
            withAnimation(.spring(response: 0.35, dampingFraction: 0.86)) { presentation.isPresented = isPresented }
            try await Task.sleep(for: .seconds(1))
            #expect(panel.widths.count > 2, "\(panel.widths)")
        }
        panel.isLoaded = true
        try await Task.sleep(for: .milliseconds(100))

        // A panel that opens during a slide finds the page already in place.
        withAnimation(.spring(response: 0.35, dampingFraction: 0.86)) { presentation.isPresented = true }
        try await Task.sleep(for: .milliseconds(60))
        #expect((page.layer.animationKeys() ?? []).isEmpty == false)
        panel.isOpen = true
        try await Task.sleep(for: .milliseconds(60))
        #expect((page.layer.animationKeys() ?? []).isEmpty)
        #expect(presentation.isSettledPresented)
    }

    private struct Probe: UIViewRepresentable {
        final class ProbeView: UIView {}

        let tag: Int

        func makeUIView(context _: Context) -> ProbeView {
            let view = ProbeView()
            view.tag = self.tag
            return view
        }

        func updateUIView(_: ProbeView, context _: Context) {}
    }

    /// An iPad's header floats over the chat, with glass buttons at both ends.
    @Test(arguments: [false, true])
    func `the floating header stays in place and usable while the chat slides`(isRightToLeft: Bool) async throws {
        func button(_ tag: Int) -> some View {
            Probe(tag: tag).frame(width: 44, height: 44).glassEffect(.regular.interactive(), in: Circle())
        }
        let model = OpenClawChatViewModel(
            sessionKey: "main", transport: LocalFixtureChatTransport(fixture: .appleReviewDemo))
        model.replaceMessages([OpenClawChatMessage(
            role: "assistant", content: [.init(type: "text", text: "Done.")], timestamp: nil)])
        let presentation = RootSidebarPresentation(isPresented: false)
        let header = GlassEffectContainer(spacing: 8) {
            HStack {
                button(1)
                Spacer()
                button(2)
            }
        }
        let host = UIHostingController(rootView: SlideHarness(
            presentation: presentation,
            isDrawer: false,
            slidesPage: true,
            isRightToLeft: isRightToLeft,
            detail: NavigationStack {
                OpenClawChatView(viewModel: model, loadsOnAppear: false, showsComposer: false)
                    .overlay { button(3).chatPaneCentered() }
            }
            .environment(\.openClawChatFloatingHeader, AnyView(header))
            .environment(\.openClawChatPane, presentation.chatPane)))
        let window = try Self.present(host, size: CGSize(width: 900, height: 1000))
        defer {
            window.isHidden = true
            window.rootViewController = nil
            model.detachTransport()
        }
        try await Task.sleep(for: .milliseconds(500))
        let container = try #require(Self.descendant(RootSidebarCardContainerView.self, of: window))
        func drawnCenter(_ tag: Int) throws -> CGPoint {
            let probe = try #require(Self.descendant(Probe.ProbeView.self, of: window, where: { $0.tag == tag }))
            let shift = sequence(first: probe as UIView, next: \.superview)
                .reduce(0) { $0 + ($1.layer.presentation()?.affineTransform().tx ?? 0) }
            let center = probe.convert(CGPoint(x: probe.bounds.midX, y: probe.bounds.midY), to: window)
            return CGPoint(x: center.x + shift, y: center.y)
        }

        for isPresented in [true, false] {
            let start = try (1...3).map { try drawnCenter($0).x }
            withAnimation(.spring(response: 0.35, dampingFraction: 0.86)) { presentation.isPresented = isPresented }
            var seen: [[CGFloat]] = []
            var takesTouches: [Bool] = []
            let began = ContinuousClock.now
            while began.duration(to: .now) < .seconds(1) {
                try await Task.sleep(for: .milliseconds(4))
                try seen.append((1...3).map { try drawnCenter($0).x })
                if !presentation.isSettledPresented == isPresented {
                    let hit = try window.hitTest(drawnCenter(1), with: nil)
                    takesTouches.append(hit != nil && hit !== container)
                }
            }
            let end = try (1...3).map { try drawnCenter($0).x }
            #expect(abs(end[0] - start[0]) > 200 && abs(end[1] - start[1]) < 2 && abs(end[2] - start[2]) > 100)
            for part in 0..<3 {
                // The spring itself passes its end by a point or two.
                let range = min(start[part], end[part]) - 4...max(start[part], end[part]) + 4
                let xs = seen.map { $0[part] }
                #expect(xs.allSatisfy { range.contains($0) }, "\(part + 1): \(start[part]) \(end[part]) \(xs)")
            }
            #expect(!takesTouches.isEmpty && takesTouches.allSatisfy(\.self), "\(takesTouches)")
        }

        // A slide that turns back keeps the header in place too.
        let trailing = try drawnCenter(2).x
        for isPresented in [true, false] {
            withAnimation(.spring(response: 0.35, dampingFraction: 0.86)) { presentation.isPresented = isPresented }
            let began = ContinuousClock.now
            while began.duration(to: .now) < .milliseconds(isPresented ? 100 : 600) {
                try await Task.sleep(for: .milliseconds(4))
                let x = try drawnCenter(2).x
                #expect(abs(x - trailing) < 40, "\(x) \(trailing)")
            }
        }
    }

    @Test func `a chat slides only once its history has replaced the placeholder`() async throws {
        let model = OpenClawChatViewModel(
            sessionKey: "main", transport: LocalFixtureChatTransport(fixture: .appleReviewDemo))
        model.isLoading = true
        let presentation = RootSidebarPresentation(isPresented: false)
        let host = UIHostingController(rootView: SlideHarness(
            presentation: presentation,
            isDrawer: false,
            slidesPage: true,
            detail: NavigationStack {
                OpenClawChatView(viewModel: model, loadsOnAppear: false, composerChrome: .clean)
            }
            .environment(\.openClawChatPane, presentation.chatPane)))
        let window = try Self.present(host, size: CGSize(width: 900, height: 1000))
        defer {
            window.isHidden = true
            window.rootViewController = nil
            model.detachTransport()
        }
        try await Task.sleep(for: .milliseconds(500))
        #expect(!presentation.chatPane.canSlide)

        model.replaceMessages([OpenClawChatMessage(
            role: "assistant", content: [.init(type: "text", text: "Done.")], timestamp: nil)])
        model.isLoading = false
        try await Task.sleep(for: .milliseconds(800))
        #expect(presentation.chatPane.canSlide)
    }

    @Observable
    fileprivate final class PanelState {
        var isOpen = false
        var isLoaded = true
        @ObservationIgnored var widths: [CGFloat] = []
    }

    private struct PanelDetail: View {
        let panel: PanelState

        var body: some View {
            Color.clear
                .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { self.panel.widths.append($0) }
                .background { if self.panel.isLoaded { Color.clear.modifier(ChatSlidingPage()) } }
                .overlay { if self.panel.isOpen { Color.clear.modifier(ChatFloatingPanel()) } }
        }
    }

    /// A chat that resizes on every frame wraps its text and lays out its list each time.
    @Test(arguments: [false, true], [false, true])
    func `the chat takes its new width once and slides beside a persistent sidebar`(
        reverses: Bool,
        isRightToLeft: Bool) async throws
    {
        let model = OpenClawChatViewModel(
            sessionKey: "main", transport: LocalFixtureChatTransport(fixture: .appleReviewDemo))
        let text = String(repeating: "Each word can move to another line. ", count: 20)
        let sender = #","__openclaw":{"id":"own","senderIdentity":{"type":"profile","id":"you"},"senderName":"Me"}"#
        let messages = try [("user", sender), ("assistant", "")].map { role, author in
            let json = #"{"role":"\#(role)","content":"\#(text)"\#(author)}"#
            return try JSONDecoder().decode(OpenClawChatMessage.self, from: Data(json.utf8))
        }
        model.sessionPresence.viewerProfileID = "you"
        model.replaceMessages(messages)
        let presentation = RootSidebarPresentation(isPresented: false)
        let host = UIHostingController(rootView: SlideHarness(
            presentation: presentation,
            isDrawer: false,
            slidesPage: true,
            isRightToLeft: isRightToLeft,
            detail: NavigationStack {
                OpenClawChatView(viewModel: model, loadsOnAppear: false, showsComposer: false)
            }
            .environment(\.openClawChatPane, presentation.chatPane)))
        let size = CGSize(width: 900, height: 1400)
        let window = try Self.present(host, size: size)
        defer {
            window.isHidden = true
            window.rootViewController = nil
            model.detachTransport()
        }
        try await Task.sleep(for: .milliseconds(500))
        let container = try #require(Self.descendant(RootSidebarCardContainerView.self, of: window))
        let page = try #require(container.content)
        let list = try #require(Self.descendant(UICollectionView.self, of: page))
        let column = try #require(Self.descendant(OpenClawChatPaneAnchor.self, of: page, where: { $0.part == .column }))
        let anchor = try #require(Self.descendant(OpenClawChatPaneAnchor.self, of: list))
        let ownRow = try #require(sequence(first: anchor as UIView, next: \.superview)
            .first { $0 is UICollectionViewCell })
        func shift(_ view: UIView) -> CGFloat {
            view.layer.presentation()?.affineTransform().tx ?? 0
        }
        // Where the reply and the person's own message are drawn, as distances from the leading side.
        func edges() -> (leading: CGFloat, trailing: CGFloat) {
            let frame = column.convert(column.bounds, to: window)
            let reply = shift(page) + shift(list)
            let own = reply + shift(ownRow)
            return isRightToLeft
                ? (size.width - frame.maxX - reply, size.width - frame.minX - own)
                : (frame.minX + reply, frame.maxX + own)
        }
        let start = edges()
        var layouts: Set<[CGFloat]> = []
        var leading: [CGFloat] = []
        var trailing: [CGFloat] = []
        var touchesOnOwnRow: [Bool] = []
        func watch(for duration: Duration) async throws {
            let began = ContinuousClock.now
            while began.duration(to: .now) < duration {
                try await Task.sleep(for: .milliseconds(4))
                layouts.insert([list.bounds.width.rounded(), list.contentSize.height.rounded()])
                leading.append(edges().leading)
                trailing.append(edges().trailing)
                if abs(shift(page)) > 40 {
                    let center = ownRow.convert(CGPoint(x: ownRow.bounds.midX, y: ownRow.bounds.midY), to: container)
                    touchesOnOwnRow.append(container.hitTest(center, with: nil) === container)
                }
            }
        }
        func toggle(_ isPresented: Bool) {
            withAnimation(.spring(response: 0.35, dampingFraction: 0.86)) { presentation.isPresented = isPresented }
        }
        let wide = [list.bounds.width.rounded(), list.contentSize.height.rounded()]

        toggle(true)
        try await watch(for: .milliseconds(120))
        // Still on its way, from where it was.
        #expect(leading.contains { $0 < start.leading + 200 }, "\(leading)")
        #expect(!presentation.isSettledPresented)
        if reverses { toggle(false) }
        try await watch(for: .seconds(1))

        let end = [list.bounds.width.rounded(), list.contentSize.height.rounded()]
        // A list that reached under the bars on the sidebar's side gives up that strip too.
        let insets = window.safeAreaInsets
        let strip = (isRightToLeft ? insets.right : insets.left).rounded()
        #expect(reverses ? end == wide : end[0] == wide[0] - 316 - strip, "\(wide) \(end) \(insets)")
        #expect(layouts.count <= 2, "\(layouts)")
        // Own messages only cross the difference between the two layouts' margins, not the sidebar's width.
        #expect(trailing.allSatisfy { abs($0 - start.trailing) < 316 / 3 }, "\(trailing)")
        // The row is drawn away from its views, so nothing in it takes a tap meant for something else.
        #expect(!touchesOnOwnRow.isEmpty && touchesOnOwnRow.allSatisfy(\.self), "\(touchesOnOwnRow)")
        #expect(presentation.isSettledPresented == !reverses)
        #expect((page.layer.animationKeys() ?? []).isEmpty && (ownRow.layer.animationKeys() ?? []).isEmpty)
        #expect(list.clipsToBounds)
    }

    @Test func `a drawer that fades with Reduce Motion still settles`() async throws {
        let presentation = RootSidebarPresentation(isPresented: false)
        let host = UIHostingController(rootView: SlideHarness(
            presentation: presentation, reduceMotion: true, detail: Color.clear))
        let window = try Self.present(host)
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }
        for isPresented in [true, false] {
            withAnimation(.easeOut(duration: 0.16)) { presentation.isPresented = isPresented }
            try await Task.sleep(for: .seconds(1))
            #expect(presentation.isSettledPresented == isPresented)
        }
    }

    @Test(arguments: [false, true])
    func `a pan takes the card from where it is and stops at its ends`(slidesLeft: Bool) async throws {
        let sign: CGFloat = slidesLeft ? -1 : 1
        let presentation = RootSidebarPresentation(isPresented: false)
        let motion = RootSidebarCardMotion()
        let host = UIViewController()
        host.view.addSubview(motion.containerView)
        let window = try Self.present(host)
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }
        motion.containerView.frame = window.bounds
        let layout = RootSidebarCardMotion.Layout(
            openOffset: 316, animates: true, slidesLeft: slidesLeft, hasVerticalToolbar: false)
        motion.update(presentation: presentation, isPresented: false, layout: layout, animated: false)

        for (drag, offset): (CGFloat, CGFloat) in [(120, 120), (400, 316), (-5, 0)] {
            motion.track(dragOffset: drag)
            #expect(motion.translation * sign == offset)
        }
        motion.endTracking(isPresented: false, velocity: 0)
        try await Task.sleep(for: .seconds(1))

        // Slows the slide so the grab lands inside it on a busy machine.
        window.layer.speed = 0.1
        presentation.isPresented = true
        motion.update(presentation: presentation, isPresented: true, layout: layout, animated: true)
        #expect(motion.translation * sign == 316)
        try await Task.sleep(for: .milliseconds(600))
        let clip = try #require(motion.containerView.subviews.last?.subviews.first(where: \.clipsToBounds)?.layer)
        let corner = try #require(clip.presentation()).cornerRadius
        motion.track(dragOffset: 0)
        #expect(abs(clip.cornerRadius - corner) < 1, "\(clip.cornerRadius) \(corner)")
        let grabbed = motion.translation * sign
        #expect(grabbed > 0 && grabbed < 300, "\(grabbed)")
        #expect(motion.action(for: .close, translation: -70, velocity: 0) == .close)
        for drag: CGFloat in [10, -10] {
            motion.track(dragOffset: drag)
            #expect(abs(motion.translation * sign - max(0, grabbed + drag)) < 0.01)
            #expect(abs(clip.cornerRadius - corner) < 8, "\(clip.cornerRadius) \(corner)")
        }
        window.layer.speed = 1

        motion.endTracking(isPresented: true, velocity: 0)
        #expect(presentation.isTracking)
        try await Task.sleep(for: .seconds(1))
        #expect(motion.translation * sign == 316)
        #expect(presentation.isSettledPresented)
        #expect(!presentation.isTracking)
    }

    /// Keeps its button at one place on screen, like the iPhone Duo's vertical bar.
    private final class StillBar: UIView {
        let button = UIView()
        var translation: () -> CGFloat = { 0 }

        override func layoutSubviews() {
            super.layoutSubviews()
            self.button.frame = CGRect(x: 340 - self.translation(), y: 100, width: 44, height: 44)
        }
    }

    @Test func `a pan that grabs a sliding card stops the side buttons' own slide`() async throws {
        let presentation = RootSidebarPresentation(isPresented: false)
        let motion = RootSidebarCardMotion()
        let host = UIViewController()
        host.view.addSubview(motion.containerView)
        let window = try Self.present(host)
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }
        let page = UIView()
        let bar = StillBar(frame: window.bounds)
        bar.translation = { [motion] in motion.translation }
        bar.addSubview(bar.button)
        page.addSubview(bar)
        motion.install(content: page)
        motion.bars = { [bar] }
        motion.containerView.frame = window.bounds
        let layout = RootSidebarCardMotion.Layout(
            openOffset: 308, animates: true, slidesLeft: false, hasVerticalToolbar: true)
        motion.update(presentation: presentation, isPresented: false, layout: layout, animated: false)
        window.layoutIfNeeded()

        window.layer.speed = 0.1
        presentation.isPresented = true
        motion.update(presentation: presentation, isPresented: true, layout: layout, animated: true)
        window.layoutIfNeeded()
        #expect(bar.button.layer.animationKeys()?.isEmpty == false)
        try await Task.sleep(for: .milliseconds(300))
        motion.track(dragOffset: 0)
        #expect((bar.button.layer.animationKeys() ?? []).isEmpty)
    }

    @Test func `a pan from rest settles by its own distance beside the side rail`() {
        let layout = RootSidebarCardMotion.Layout(
            openOffset: 308, animates: true, slidesLeft: false, hasVerticalToolbar: true)
        for (isPresented, intent, sign) in [
            (false, SidebarDrawerGesturePolicy.Intent.open, 1 as CGFloat),
            (true, .close, -1),
        ] {
            let presentation = RootSidebarPresentation(isPresented: isPresented)
            let motion = RootSidebarCardMotion()
            motion.update(presentation: presentation, isPresented: isPresented, layout: layout, animated: false)
            motion.track(dragOffset: 0)
            #expect(motion.action(for: intent, translation: 80 * sign, velocity: 0) == .ignore)
            #expect(motion.action(for: intent, translation: 81 * sign, velocity: 0) != .ignore)
        }
    }

    @Test(arguments: [true, false])
    func `a pan released at its end settles without another slide`(isPresented: Bool) async throws {
        let presentation = RootSidebarPresentation(isPresented: !isPresented)
        let motion = RootSidebarCardMotion()
        let host = UIViewController()
        host.view.addSubview(motion.containerView)
        let window = try Self.present(host)
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }
        motion.containerView.frame = window.bounds
        let layout = RootSidebarCardMotion.Layout(
            openOffset: 316, animates: true, slidesLeft: false, hasVerticalToolbar: false)
        motion.update(presentation: presentation, isPresented: !isPresented, layout: layout, animated: false)

        motion.track(dragOffset: isPresented ? 316 : -316)
        presentation.isPresented = isPresented
        motion.endTracking(isPresented: isPresented, velocity: 0)
        #expect((motion.containerView.subviews.last?.layer.animationKeys() ?? []).isEmpty)
        try await Task.sleep(for: .milliseconds(100))

        #expect(presentation.isSettledPresented == isPresented)
        #expect(!presentation.isTracking)
    }

    @Test(arguments: [200, 1500])
    func `reopening during a close rounds the corners again`(milliseconds: Int) async throws {
        let presentation = RootSidebarPresentation(isPresented: true)
        let motion = RootSidebarCardMotion()
        let host = UIViewController()
        host.view.addSubview(motion.containerView)
        let window = try Self.present(host)
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }
        motion.containerView.frame = window.bounds
        let layout = RootSidebarCardMotion.Layout(
            openOffset: 316, animates: true, slidesLeft: false, hasVerticalToolbar: false)
        motion.update(presentation: presentation, isPresented: true, layout: layout, animated: false)
        CATransaction.flush()

        window.layer.speed = 0.1
        presentation.isPresented = false
        motion.update(presentation: presentation, isPresented: false, layout: layout, animated: true)
        try await Task.sleep(for: .milliseconds(milliseconds))
        let clip = try #require(motion.containerView.subviews.last?.subviews.first(where: \.clipsToBounds)?.layer)
        let visible = try #require(clip.presentation()).cornerRadius
        presentation.isPresented = true
        motion.update(presentation: presentation, isPresented: true, layout: layout, animated: true)

        #expect(clip.cornerRadius == RootSidebarCardMotion.cornerRadius)
        let growth = clip.animationKeys()?.compactMap { clip.animation(forKey: $0) as? CABasicAnimation }.first
        let start = growth?.fromValue as? CGFloat ?? clip.cornerRadius
        #expect(abs(start - visible) < 1, "\(start) \(visible)")
    }

    @Test func `the corners square off while the card closes`() throws {
        let presentation = RootSidebarPresentation(isPresented: true)
        let motion = RootSidebarCardMotion()
        let host = UIViewController()
        host.view.addSubview(motion.containerView)
        let window = try Self.present(host)
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }
        motion.containerView.frame = window.bounds
        let layout = RootSidebarCardMotion.Layout(
            openOffset: 316, animates: true, slidesLeft: false, hasVerticalToolbar: false)
        motion.update(presentation: presentation, isPresented: true, layout: layout, animated: false)
        CATransaction.flush()

        presentation.isPresented = false
        motion.update(presentation: presentation, isPresented: false, layout: layout, animated: true)

        let clip = try #require(motion.containerView.subviews.last?.subviews.first(where: \.clipsToBounds)?.layer)
        let corners = try #require(clip.animationKeys()?.compactMap { clip.animation(forKey: $0) }
            .compactMap { $0 as? CAKeyframeAnimation }.first)
        let radii = try #require(corners.values as? [CGFloat])
        #expect(clip.cornerRadius == 0)
        #expect(radii.first == RootSidebarCardMotion.cornerRadius)
        #expect(zip(radii, radii.dropFirst()).allSatisfy { $0 >= $1 && $0 - $1 < 8 })
        #expect(try #require(radii.last) < 0.5)
    }

    @Test(arguments: [true, false])
    func `turning on Reduce Motion during a slide settles the drawer`(isPresented: Bool) async throws {
        let presentation = RootSidebarPresentation(isPresented: !isPresented)
        let motion = RootSidebarCardMotion()
        let host = UIViewController()
        host.view.addSubview(motion.containerView)
        let window = try Self.present(host)
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }
        motion.containerView.frame = window.bounds
        var layout = RootSidebarCardMotion.Layout(
            openOffset: 316, animates: true, slidesLeft: false, hasVerticalToolbar: false)
        motion.update(presentation: presentation, isPresented: !isPresented, layout: layout, animated: false)

        presentation.isPresented = isPresented
        motion.update(presentation: presentation, isPresented: isPresented, layout: layout, animated: true)
        #expect(presentation.isSettledPresented != isPresented)
        layout.openOffset = 0
        layout.animates = false
        motion.update(presentation: presentation, isPresented: isPresented, layout: layout, animated: false)
        try await Task.sleep(for: .milliseconds(100))

        #expect(motion.translation == 0)
        #expect(presentation.isSettledPresented == isPresented)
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
