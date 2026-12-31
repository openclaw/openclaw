import OpenClawChatUI
import SwiftUI

/// Sidebar visibility. Only small leaf views and modifiers read it, so a toggle does not
/// re-evaluate the shell or RootTabs, which would re-run the sidebar and destination views.
@Observable
final class RootSidebarPresentation {
    @ObservationIgnored private var presented: Bool

    /// Animated card position.
    var isPresented: Bool {
        get {
            self.access(keyPath: \.isPresented)
            return self.presented
        }
        set {
            guard self.presented != newValue else { return }
            self.presented = newValue
            self.withMutation(keyPath: \.isPresented) {}
        }
    }

    /// Follows `isPresented` once the toggle animation settles. Content that pauses or
    /// restyles behind the drawer reads this, so its work never delays the animation.
    var isSettledPresented: Bool

    /// The menu button's top in the window. iOS moves the vertical bar's buttons down, for example below a
    /// Live Activity, without changing the safe area.
    var menuButtonTop: CGFloat?

    /// The bottom of the space above the keyboard or home indicator, in the window.
    var contentBottom: CGFloat?

    init(isPresented: Bool) {
        self.presented = isPresented
        self.isSettledPresented = isPresented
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
    let onShow: () -> Void
    let onHide: () -> Void
    let sidebar: Sidebar
    let detail: Detail
    let contentSafeAreaInsets: EdgeInsets

    /// Card displacement of the pan in flight; the drawer's per-frame state lives only here.
    @State private var dragOffset: CGFloat = 0

    var body: some View {
        ZStack(alignment: .leading) {
            // The body never reads `presentation`: re-evaluating it would make SwiftUI
            // re-check `sidebar` and `detail`, which re-runs any with stateful properties.
            self.sidebarLayer
                .modifier(RootSidebarLayerPresentation(
                    presentation: self.presentation,
                    dragOffset: self.dragOffset,
                    sidebarWidth: self.sidebarWidth,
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

            self.detail
                .modifier(RootSidebarContentCard(
                    presentation: self.presentation,
                    dragOffset: self.dragOffset,
                    sidebarWidth: self.sidebarWidth,
                    isDrawerLayout: self.isDrawerLayout,
                    reduceMotion: self.reduceMotion,
                    animation: self.animation,
                    contentSafeAreaInsets: self.contentSafeAreaInsets))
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
            sidebarWidth: self.sidebarWidth,
            isDrawerLayout: self.isDrawerLayout,
            openingRegion: self.openingRegion,
            reduceMotion: self.reduceMotion,
            opensTowardLeading: self.verticalToolbarEdge == .leading,
            onChanged: { offset in
                withTransaction(\.tracksVelocity, true) { self.dragOffset = offset }
            },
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

    /// Releases the card from the finger and settles it in one animated transaction.
    private func settleDrag(_ action: SidebarDrawerGesturePolicy.Action) {
        withAnimation(self.animation) {
            self.dragOffset = 0
            switch action {
            case .open:
                self.onShow()
            case .close:
                self.onHide()
            case .ignore:
                break
            }
        }
    }
}

private struct RootSidebarDrawerGestures: ViewModifier {
    let presentation: RootSidebarPresentation
    let sidebarWidth: CGFloat
    let isDrawerLayout: Bool
    let openingRegion: SidebarDrawerGesturePolicy.OpeningRegion
    let reduceMotion: Bool
    let opensTowardLeading: Bool
    let onChanged: (CGFloat) -> Void
    let onEnded: (SidebarDrawerGesturePolicy.Action) -> Void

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
            sidebarWidth: self.sidebarWidth,
            opensTowardLeading: self.opensTowardLeading,
            onChanged: self.onChanged,
            onEnded: self.onEnded)
    }
}

private struct RootSidebarLayerPresentation: ViewModifier {
    @Environment(\.colorScheme) private var colorScheme

    let presentation: RootSidebarPresentation
    let dragOffset: CGFloat
    let sidebarWidth: CGFloat
    let isDrawerLayout: Bool
    let reduceMotion: Bool
    let animation: Animation?

    func body(content: Content) -> some View {
        let isPresented = self.presentation.isPresented
        let reveal = self.sidebarWidth > 0 ? RootTabs.sidebarContentOffset(
            sidebarWidth: self.sidebarWidth,
            isVisible: isPresented,
            dragOffset: self.dragOffset,
            reduceMotion: self.reduceMotion) / self.sidebarWidth : 1
        let shade = self.colorScheme == .dark ? 0.24 : 0.14
        return content
            .environment(
                \.sessionActivityRingsVisible,
                isPresented || self.presentation.isSettledPresented ||
                    (self.isDrawerLayout && reveal > 0))
            .overlay {
                if self.isDrawerLayout, !self.reduceMotion {
                    Color.black.opacity(shade * (1 - min(1, max(0, Double(reveal)))))
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                }
            }
            .opacity(!isPresented && (!self.isDrawerLayout || self.reduceMotion) ? 0 : 1)
            .accessibilityHidden(!isPresented)
            .allowsHitTesting(isPresented)
            .animation(self.animation, value: isPresented)
    }
}

private struct RootSidebarContentCard: ViewModifier {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.openClawHasVerticalToolbar) private var hasVerticalToolbar
    @Environment(\.openClawVerticalToolbarEdge) private var verticalToolbarEdge
    @Environment(\.displayScale) private var displayScale

    let presentation: RootSidebarPresentation
    let dragOffset: CGFloat
    let sidebarWidth: CGFloat
    let isDrawerLayout: Bool
    let reduceMotion: Bool
    let animation: Animation?
    let contentSafeAreaInsets: EdgeInsets

    func body(content: Content) -> some View {
        let isPresented = self.presentation.isPresented
        let fades = self.reduceMotion && !self.hasVerticalToolbar
        let offset = self.isDrawerLayout
            ? RootTabs.sidebarContentOffset(
                sidebarWidth: self.sidebarWidth,
                isVisible: isPresented,
                dragOffset: self.dragOffset,
                reduceMotion: fades)
            : 0
        let progress = self.sidebarWidth > 0 ? offset / self.sidebarWidth : 0
        let shade = self.hasVerticalToolbar ? 0 : min(1, max(0, Double(progress)))
        let shape = RootSidebarContentClipShape(progress: progress, safeAreaInsets: self.contentSafeAreaInsets)
        return content
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            // RootTabs always supplies its shared NavigationStack here. Expanding
            // that stack paints destination backgrounds through the rounded safe
            // areas while navigation chrome keeps destination content inset.
            .background(OpenClawProBackground())
            .ignoresSafeArea(.container, edges: self.isDrawerLayout ? .vertical : [])
            // The vertical bar's controls stay usable beside the open drawer; the dismissal layer covers the rest.
            .allowsHitTesting(!self.isDrawerLayout || !isPresented || self.hasVerticalToolbar)
            .overlay {
                // Mounted only while it draws: at zero opacity SwiftUI still exposed this full-screen layer as a
                // blank accessibility element in front of every control, despite accessibilityHidden.
                if shade > 0 {
                    OpenClawProBackground()
                        .opacity(shade * 0.24)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                }
            }
            // Keep the chat card round at the screen edge, including behind system bars.
            .clipShape(shape)
            .overlay {
                if self.isDrawerLayout, self.colorScheme == .dark {
                    shape.stroke(.white.opacity(shade * 0.12), lineWidth: 1 / self.displayScale)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                }
            }
            .shadow(color: .black.opacity(shade * 0.14), radius: 14, x: -4)
            .modifier(RootSidebarCardOffset(
                offset: self.isDrawerLayout && self.hasVerticalToolbar
                    ? min(offset, self.sidebarWidth - RootSideRail.coveredCardOverlap)
                    : offset,
                direction: self.verticalToolbarEdge == .leading ? -1 : 1))
            // Change only geometry, never the detail's structural identity, when
            // crossing the breakpoint or toggling a persistent sidebar.
            .padding(.leading, !self.isDrawerLayout && isPresented ? self.sidebarWidth : 0)
            .opacity(self.isDrawerLayout && fades && isPresented ? 0 : 1)
            .accessibilityHidden(self.isDrawerLayout && isPresented)
            .transaction(value: isPresented) { transaction in
                ChatScrollSignpost.sidebarDrawer(&transaction)
                transaction.addAnimationCompletion {
                    self.presentation.isSettledPresented = self.presentation.isPresented
                }
            }
            .animation(self.reduceMotion && self.hasVerticalToolbar ? nil : self.animation, value: isPresented)
    }
}

/// Moves the card away from the vertical bar's edge without letting the closing spring carry it past rest. The card
/// has to keep touching the bar's screen edge, or iOS briefly swaps its vertical bar for a horizontal one.
private struct RootSidebarCardOffset: ViewModifier, Animatable {
    nonisolated var offset: CGFloat
    let direction: CGFloat

    nonisolated var animatableData: CGFloat {
        get { self.offset }
        set { self.offset = newValue }
    }

    func body(content: Content) -> some View {
        content.offset(x: self.direction * max(0, self.offset))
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

struct RootSidebarContentClipShape: Shape {
    var progress: CGFloat
    let safeAreaInsets: EdgeInsets

    var animatableData: CGFloat {
        get { self.progress }
        set { self.progress = newValue }
    }

    func path(in rect: CGRect) -> Path {
        let bounds = CGRect(
            x: rect.minX - self.safeAreaInsets.leading,
            y: rect.minY - self.safeAreaInsets.top,
            width: rect.width + self.safeAreaInsets.leading + self.safeAreaInsets.trailing,
            height: rect.height + self.safeAreaInsets.top + self.safeAreaInsets.bottom)
        // Grow the corners quickly as the card leaves the edge, then translate it at that shape.
        let radius = 52 * min(1, max(0, self.progress * 3))
        return RoundedRectangle(cornerRadius: radius, style: .continuous).path(in: bounds)
    }
}

/// UIKit grants a navigation controller its system minimum layout margins only
/// while its view touches the screen edge. The sidebar shell slides the detail card away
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
