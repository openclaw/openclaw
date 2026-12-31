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
                onShow: {},
                onHide: {},
                sidebar: SidebarTarget(),
                detail: self.detail,
                contentSafeAreaInsets: .init())
                .environment(\.layoutDirection, self.isRightToLeft ? .rightToLeft : .leftToRight)
        }
    }

    /// Core Animation runs a slide only in a window on screen; a window without a scene lands it at once.
    private static func present(_ host: UIViewController) throws -> UIWindow {
        let scene = try #require(UIApplication.shared.connectedScenes.lazy.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 402, height: 874)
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

    static func descendant<Match: UIView>(_: Match.Type, of root: UIView) -> Match? {
        if let match = root as? Match { return match }
        return root.subviews.lazy.compactMap { self.descendant(Match.self, of: $0) }.first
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

    @Test func `a page keeps the touches it still covers while a persistent sidebar opens`() async throws {
        let presentation = RootSidebarPresentation(isPresented: false)
        let host = UIHostingController(rootView: SlideHarness(
            presentation: presentation,
            isDrawer: false,
            detail: NavigationStack { List { Text(verbatim: "Row") } }))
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
