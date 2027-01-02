import OpenClawChatUI
import SwiftUI

/// Sidebar visibility. Only small leaf views and modifiers read it, so a toggle does not
/// re-evaluate the shell or RootTabs, which would re-run the sidebar and destination views.
@Observable
final class RootSidebarPresentation {
    @ObservationIgnored private var presented: Bool
    @ObservationIgnored private var isDrawerLayout = false

    /// Animated card position.
    var isPresented: Bool {
        get {
            self.access(keyPath: \.isPresented)
            return self.presented
        }
        set {
            guard self.presented != newValue else { return }
            self.presented = newValue
            if !self.isDrawerLayout {
                // A resize that turns back stays one; a slide cannot start from the middle of it.
                let resizesPage = self.runningResizes > 0 || !self.chatPane.canSlide
                if self.resizesPage != resizesPage { self.resizesPage = resizesPage }
                self.chatPane.animation = resizesPage ? nil : RootSidebarCardMotion.animation(presenting: newValue)
                self.chatPane.isSlideCut = false
                self.chatPane.isInset = newValue
            }
            self.withMutation(keyPath: \.isPresented) {}
        }
    }

    /// Follows `isPresented` once the toggle animation settles. Content that pauses or
    /// restyles behind the drawer reads this, so its work never delays the animation.
    var isSettledPresented: Bool

    /// A drawer pan holds the card, or let go of it and it hasn't landed yet. The sidebar shows its activity
    /// rings while a pan reveals it.
    var isTracking = false

    /// The latest toggle resizes the page beside a persistent sidebar on every frame instead of sliding it.
    private(set) var resizesPage = false

    /// Resizes that have not ended. SwiftUI can split one toggle into several, and turning back adds more.
    @ObservationIgnored fileprivate var runningResizes = 0

    /// Tells the chat's composer about the sidebar beside it.
    @ObservationIgnored let chatPane: OpenClawChatPane

    /// The menu button's top in the window. iOS moves the vertical bar's buttons down, for example below a
    /// Live Activity, without changing the safe area.
    var menuButtonTop: CGFloat?

    /// The bottom of the space above the keyboard or home indicator, in the window.
    var contentBottom: CGFloat?

    init(isPresented: Bool) {
        self.presented = isPresented
        self.isSettledPresented = isPresented
        self.chatPane = OpenClawChatPane(isInset: isPresented)
    }

    /// Shows or hides the sidebar as part of a new window layout, without a slide.
    func place(isPresented: Bool) {
        self.isPresented = isPresented
        self.isSettledPresented = isPresented
        if !self.isDrawerLayout { self.chatPane.animation = nil }
    }

    func updateLayout(isDrawerLayout: Bool) {
        self.isDrawerLayout = isDrawerLayout
        guard !isDrawerLayout else { return }
        let resizesPage = self.runningResizes > 0 || !self.chatPane.canSlide
        if self.resizesPage != resizesPage { self.resizesPage = resizesPage }
        if self.chatPane.isInset != self.presented { self.chatPane.isInset = self.presented }
        self.chatPane.animation = nil
        self.chatPane.isSlideCut = false
    }
}

struct RootSidebarShell<Sidebar: View, Detail: View>: View {
    @Environment(\.displayScale) private var displayScale
    @Environment(\.openClawVerticalToolbarEdge) private var verticalToolbarEdge

    let sidebarWidth: CGFloat
    let isDrawerLayout: Bool
    let presentation: RootSidebarPresentation
    let openingRegion: SidebarDrawerGesturePolicy.OpeningRegion
    let reduceMotion: Bool
    let animation: Animation?
    /// The page takes its final width at once beside a persistent sidebar, and Core Animation slides it there.
    var slidesPage = false
    let onShow: () -> Void
    let onHide: () -> Void
    let sidebar: Sidebar
    let detail: Detail
    let contentSafeAreaInsets: EdgeInsets

    /// Slides the card. The drawer's per-frame state lives only in the card's layers.
    @State private var cardMotion = RootSidebarCardMotion()

    var body: some View {
        ZStack(alignment: .leading) {
            // The body never reads `presentation`: re-evaluating it would make SwiftUI
            // re-check `sidebar` and `detail`, which re-runs any with stateful properties.
            self.sidebarLayer
                .modifier(RootSidebarLayerPresentation(
                    presentation: self.presentation,
                    isDrawerLayout: self.isDrawerLayout,
                    reduceMotion: self.reduceMotion,
                    animation: self.animation))
                .accessibilityAction(.escape) { if self.isDrawerLayout { self.onHide() } }
                .padding(.leading, self.isDrawerLayout ? RootSideRail.leadingStripInset(
                    edge: self.verticalToolbarEdge,
                    safeAreaLeading: self.contentSafeAreaInsets.leading) : 0)
                .ignoresSafeArea(.container, edges: self.isDrawerLayout ? .vertical : [])
                // Beside the vertical bar the footer is in the rail; any other sidebar keeps it above the keyboard.
                .ignoresSafeArea(.keyboard, edges: self.isDrawerLayout && self.verticalToolbarEdge != nil ? .all : [])

            // The card spans the screen, so its corners and shadow sit at the screen edge and its pages paint
            // behind the system bars. Its content keeps the safe areas.
            RootSidebarCard(
                motion: self.cardMotion,
                content: RootSidebarCardContent(
                    detail: self.detail,
                    presentation: self.presentation,
                    sidebarWidth: self.sidebarWidth,
                    isDrawerLayout: self.isDrawerLayout,
                    slidesPage: self.slidesPage,
                    animation: self.animation))
                .ignoresSafeArea(.container)
                .background {
                    RootSidebarCardMotionDriver(
                        motion: self.cardMotion,
                        presentation: self.presentation,
                        sidebarWidth: self.sidebarWidth,
                        isDrawerLayout: self.isDrawerLayout,
                        slidesPage: self.slidesPage,
                        reduceMotion: self.reduceMotion)
                }
                .modifier(RootSidebarContentCard(
                    presentation: self.presentation,
                    isDrawerLayout: self.isDrawerLayout,
                    reduceMotion: self.reduceMotion,
                    animation: self.animation))
                .zIndex(1)

            RootSidebarDismissalLayer(
                presentation: self.presentation,
                isDrawerLayout: self.isDrawerLayout,
                sidebarWidth: self.sidebarWidth,
                onHide: self.onHide)
                .zIndex(2)
        }
        // One gesture owner for the drawer. Each UIKit pan is disabled whenever it cannot
        // act (split layout, Reduce Motion, pushed content owning the edge), so a back-swipe
        // that pops to the root cannot open the drawer with the same touch.
        .modifier(RootSidebarDrawerGestures(
            presentation: self.presentation,
            isDrawerLayout: self.isDrawerLayout,
            openingRegion: self.openingRegion,
            reduceMotion: self.reduceMotion,
            opensTowardLeading: self.verticalToolbarEdge == .leading,
            settleAction: { [cardMotion] in cardMotion.action(for: $0, translation: $1, velocity: $2) },
            onChanged: { [cardMotion] offset in cardMotion.track(dragOffset: offset) },
            onEnded: self.settleDrag))
        .background {
            if self.isDrawerLayout {
                OpenClawSidebarPalette.background.ignoresSafeArea()
            } else {
                OpenClawProBackground()
            }
        }
    }

    private var sidebarLayer: some View {
        self.sidebar
            .frame(width: self.sidebarWidth, alignment: .topLeading)
            .frame(maxHeight: .infinity, alignment: .topLeading)
            .background(OpenClawSidebarPalette.background)
            .overlay(alignment: .trailing) {
                Rectangle()
                    .fill(OpenClawSidebarPalette.hairline)
                    .frame(width: 1 / self.displayScale)
                    .opacity(self.isDrawerLayout ? 0 : 1)
            }
    }

    /// Releases the card from the finger; it slides on with the pan's velocity.
    private func settleDrag(_ action: SidebarDrawerGesturePolicy.Action, velocity: CGFloat) {
        withAnimation(self.animation) {
            switch action {
            case .open:
                self.onShow()
            case .close:
                self.onHide()
            case .ignore:
                break
            }
        }
        self.cardMotion.endTracking(isPresented: self.presentation.isPresented, velocity: velocity)
    }
}

/// The detail as the card shows it: full size on the canvas, under the system bars in the drawer layout.
private struct RootSidebarCardContent<Detail: View>: View {
    let detail: Detail
    let presentation: RootSidebarPresentation
    let sidebarWidth: CGFloat
    let isDrawerLayout: Bool
    let slidesPage: Bool
    let animation: Animation?

    var body: some View {
        self.detail
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            // RootTabs always supplies its shared NavigationStack here. Expanding
            // that stack paints destination backgrounds through the rounded safe
            // areas while navigation chrome keeps destination content inset.
            .background(OpenClawProBackground())
            .ignoresSafeArea(.container, edges: self.isDrawerLayout ? .vertical : [])
            .modifier(RootSidebarContentInset(
                presentation: self.presentation,
                sidebarWidth: self.sidebarWidth,
                isDrawerLayout: self.isDrawerLayout,
                slidesPage: self.slidesPage,
                animation: self.animation))
    }
}

/// Makes room for a persistent sidebar inside the card. Resizing the card itself moves its hosting view off the
/// screen edge for a moment, and iOS then lays its vertical bar out across the top until the slide ends.
private struct RootSidebarContentInset: ViewModifier {
    let presentation: RootSidebarPresentation
    let sidebarWidth: CGFloat
    let isDrawerLayout: Bool
    let slidesPage: Bool
    let animation: Animation?

    func body(content: Content) -> some View {
        // Change only geometry, never the detail's structural identity, when
        // crossing the breakpoint or toggling a persistent sidebar.
        let slidesPage = self.slidesPage && !self.presentation.resizesPage
        content
            .padding(.leading, !self.isDrawerLayout && self.presentation.isPresented ? self.sidebarWidth : 0)
            .modifier(RootSidebarSettlement(
                presentation: self.presentation,
                isActive: !self.isDrawerLayout && !slidesPage,
                animation: slidesPage ? nil : self.animation))
    }
}

/// Reports a transition that SwiftUI animates as settled when it ends.
private struct RootSidebarSettlement: ViewModifier {
    let presentation: RootSidebarPresentation
    let isActive: Bool
    let animation: Animation?

    func body(content: Content) -> some View {
        let isPresented = self.presentation.isPresented
        content
            .transaction(value: isPresented) { transaction in
                guard self.isActive else { return }
                ChatScrollSignpost.sidebarDrawer(&transaction)
                self.presentation.runningResizes += 1
                transaction.addAnimationCompletion {
                    self.presentation.runningResizes -= 1
                    guard self.presentation.runningResizes == 0 else { return }
                    self.presentation.isSettledPresented = self.presentation.isPresented
                }
            }
            .animation(self.animation, value: isPresented)
    }
}

private struct RootSidebarDrawerGestures: ViewModifier {
    let presentation: RootSidebarPresentation
    let isDrawerLayout: Bool
    let openingRegion: SidebarDrawerGesturePolicy.OpeningRegion
    let reduceMotion: Bool
    let opensTowardLeading: Bool
    let settleAction: (SidebarDrawerGesturePolicy.Intent, CGFloat, CGFloat) -> SidebarDrawerGesturePolicy.Action
    let onChanged: (CGFloat) -> Void
    let onEnded: (SidebarDrawerGesturePolicy.Action, CGFloat) -> Void

    func body(content: Content) -> some View {
        let policy = SidebarDrawerGesturePolicy(
            layoutMode: self.isDrawerLayout ? .drawer : .split,
            isPresented: self.presentation.isPresented,
            openingRegion: self.openingRegion,
            reduceMotion: self.reduceMotion)
        content
            .gesture(self.pan(.open, policy: policy))
            .gesture(self.pan(.close, policy: policy))
    }

    private func pan(
        _ intent: SidebarDrawerGesturePolicy.Intent,
        policy: SidebarDrawerGesturePolicy) -> SidebarDrawerPanGesture
    {
        SidebarDrawerPanGesture(
            intent: intent,
            policy: policy,
            opensTowardLeading: self.opensTowardLeading,
            settleAction: self.settleAction,
            onChanged: self.onChanged,
            onEnded: self.onEnded)
    }
}

/// Keeps the drawer's header below the status bar. An open iPhone Duo in portrait reserves the full width for a
/// clock in one corner, so a header that nothing covers moves up beside it.
struct RootSidebarTopInset: ViewModifier {
    let safeAreaTop: CGFloat
    let extraInset: CGFloat

    @State private var isTopCovered = true

    func body(content: Content) -> some View {
        let topInset = self.isTopCovered ? self.safeAreaTop : min(self.safeAreaTop, RootSideRail.sidebarHeaderInset)
        content
            .padding(.top, topInset + self.extraInset)
            .onGeometryChange(for: Bool.self) { [safeAreaTop] proxy in
                Self.isTopCovered(in: proxy, height: safeAreaTop)
            } action: { self.isTopCovered = $0 }
    }

    private nonisolated static func isTopCovered(in proxy: GeometryProxy, height: CGFloat) -> Bool {
        guard #available(iOS 27.1, *) else { return true }
        let top = CGRect(x: 0, y: 0, width: proxy.size.width, height: height)
        return proxy.reservedRegions(kind: .occlusion).contains { $0.frame.intersects(top) }
    }
}

private struct RootSidebarLayerPresentation: ViewModifier {
    let presentation: RootSidebarPresentation
    let isDrawerLayout: Bool
    let reduceMotion: Bool
    let animation: Animation?

    func body(content: Content) -> some View {
        let isPresented = self.presentation.isPresented
        // A drawer starts its rings once it has opened, or while a pan reveals it,
        // so starting them never competes with the slide.
        let ringsVisible = self.isDrawerLayout
            ? self.presentation.isSettledPresented || self.presentation.isTracking
            : isPresented || self.presentation.isSettledPresented
        return content
            .environment(\.sessionActivityRingsVisible, ringsVisible)
            .opacity(!isPresented && (!self.isDrawerLayout || self.reduceMotion) ? 0 : 1)
            .accessibilityHidden(!isPresented)
            .allowsHitTesting(isPresented)
            .animation(self.animation, value: isPresented)
    }
}

private struct RootSidebarContentCard: ViewModifier {
    @Environment(\.openClawHasVerticalToolbar) private var hasVerticalToolbar

    let presentation: RootSidebarPresentation
    let isDrawerLayout: Bool
    let reduceMotion: Bool
    let animation: Animation?

    func body(content: Content) -> some View {
        let isPresented = self.presentation.isPresented
        let fades = self.isDrawerLayout && self.reduceMotion && !self.hasVerticalToolbar
        return content
            .allowsHitTesting(!fades || !isPresented)
            .opacity(fades && isPresented ? 0 : 1)
            .accessibilityHidden(self.isDrawerLayout && isPresented)
            // A card that moves ends its own transition when it lands.
            .modifier(RootSidebarSettlement(
                presentation: self.presentation,
                isActive: fades,
                animation: self.animation))
    }
}

struct RootSidebarBarStrip: ViewModifier {
    let presentation: RootSidebarPresentation
    let isEnabled: Bool
    let animation: Animation?

    func body(content: Content) -> some View {
        let isCovered = self.isEnabled && self.presentation.isPresented
        content
            .toolbarTitleDisplayMode(self.isEnabled ? .inline : .automatic)
            .toolbar(removing: isCovered ? .title : nil)
            .overlay {
                OpenClawSidebarPalette.background
                    .ignoresSafeArea()
                    .opacity(isCovered ? 1 : 0)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
                    .animation(self.animation, value: isCovered)
            }
    }
}

struct RootSidebarCoveredBarItem: ViewModifier {
    let presentation: RootSidebarPresentation?

    func body(content: Content) -> some View {
        let isCovered = self.presentation?.isPresented == true
        content
            .opacity(isCovered ? 0 : 1)
            .allowsHitTesting(!isCovered)
            .accessibilityHidden(isCovered)
    }
}

private struct RootSidebarDismissalLayer: View {
    @Environment(\.openClawHasVerticalToolbar) private var hasVerticalToolbar

    let presentation: RootSidebarPresentation
    let isDrawerLayout: Bool
    let sidebarWidth: CGFloat
    let onHide: () -> Void

    var body: some View {
        if self.isDrawerLayout, !self.hasVerticalToolbar, self.presentation.isPresented {
            HStack(spacing: 0) {
                Color.clear
                    .frame(width: self.sidebarWidth)
                    .allowsHitTesting(false)
                Button(action: self.onHide) {
                    Color.clear
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(RootTabs.sidebarHideLabel.text)
                .accessibilityIdentifier(RootTabs.sidebarHideButtonAccessibilityIdentifier)
                .accessibilitySortPriority(-1)
            }
        }
    }
}

/// UIKit grants a navigation controller its system minimum layout margins only
/// while its view touches the screen edge. A sidebar moves the detail card away
/// from that edge, which zeroes the margins and pins native large titles flush
/// against the card. Owning the margins explicitly keeps them stable at any offset.
struct SidebarNavigationMarginAnchor: UIViewRepresentable {
    func makeUIView(context: Context) -> UIView {
        AnchorView()
    }

    func updateUIView(_ uiView: UIView, context: Context) {}

    private final class AnchorView: UIView {
        private var positionObservation: NSKeyValueObservation?

        /// UIKit recomputes the margins whenever the controller view moves, so the
        /// override follows the view's position instead of running once.
        override func didMoveToWindow() {
            super.didMoveToWindow()
            self.positionObservation = nil
            var responder: UIResponder? = self
            while let current = responder, !(current is UINavigationController) {
                responder = current.next
            }
            guard let navigation = responder as? UINavigationController else { return }
            Self.applyMargins(to: navigation)
            // Layer position only changes on the main thread, where UIKit drives layout.
            self.positionObservation = navigation.view.layer.observe(\.position) { [weak navigation] _, _ in
                MainActor.assumeIsolated {
                    guard let navigation else { return }
                    Self.applyMargins(to: navigation)
                }
            }
        }

        private static func applyMargins(to navigation: UINavigationController) {
            navigation.viewRespectsSystemMinimumLayoutMargins = false
            // The displaced controller reports zero; the window root sits at the edge.
            guard let margins = navigation.view.window?.rootViewController?.systemMinimumLayoutMargins
            else { return }
            guard navigation.view.directionalLayoutMargins != margins else { return }
            navigation.view.directionalLayoutMargins = margins
        }
    }
}
