import OpenClawChatUI
import OpenClawKit
import SwiftUI
import UIKit

/// Core Animation slides this card on the render server, so a slide keeps its frame rate while the main thread
/// is busy. A SwiftUI offset would lay out the navigation bar and transcript on every frame.
struct RootSidebarCard<Content: View>: UIViewControllerRepresentable {
    let motion: RootSidebarCardMotion
    let content: Content

    func makeUIViewController(context _: Context) -> RootSidebarCardController<Content> {
        RootSidebarCardController(motion: self.motion, rootView: self.content)
    }

    func updateUIViewController(_ controller: RootSidebarCardController<Content>, context _: Context) {
        controller.host.rootView = self.content
    }
}

final class RootSidebarCardController<Content: View>: UIViewController {
    let host: UIHostingController<Content>
    private let motion: RootSidebarCardMotion

    init(motion: RootSidebarCardMotion, rootView: Content) {
        self.motion = motion
        self.host = UIHostingController(rootView: rootView)
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder _: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func loadView() {
        self.view = self.motion.containerView
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        self.addChild(self.host)
        self.host.view.backgroundColor = .clear
        self.motion.install(content: self.host.view)
        self.motion.onMove = { [weak self] in self?.holdSafeArea() }
        self.motion.bars = { [weak self] in self?.navigationBars() ?? [] }
        self.host.didMove(toParent: self)
    }

    override func viewSafeAreaInsetsDidChange() {
        super.viewSafeAreaInsetsDidChange()
        self.holdSafeArea()
    }

    /// UIKit drops the card's side inset as the card leaves that edge, which would widen its content and lay it
    /// out again. Gives the content back what the card lost.
    private func holdSafeArea() {
        let translation = self.motion.translation
        let insets = self.view.safeAreaInsets
        let lost = UIEdgeInsets(
            top: 0,
            left: min(insets.left, max(0, translation)),
            bottom: 0,
            right: min(insets.right, max(0, -translation)))
        guard self.host.additionalSafeAreaInsets != lost else { return }
        self.host.additionalSafeAreaInsets = lost
    }

    private func navigationBars() -> [UIView] {
        var controllers: [UIViewController] = [self.host]
        while let controller = controllers.popLast() {
            if let navigation = controller as? UINavigationController {
                guard let page = navigation.topViewController?.viewIfLoaded else { return [] }
                return navigation.view.subviews.filter { !page.isDescendant(of: $0) }
            }
            controllers += controller.children
        }
        return []
    }
}

/// Only this leaf reads the presentation, so a toggle never updates the card's content.
struct RootSidebarCardMotionDriver: View {
    @Environment(\.layoutDirection) private var layoutDirection
    @Environment(\.openClawVerticalToolbarEdge) private var verticalToolbarEdge

    let motion: RootSidebarCardMotion
    let presentation: RootSidebarPresentation
    let sidebarWidth: CGFloat
    let isDrawerLayout: Bool
    let reduceMotion: Bool

    var body: some View {
        let hasVerticalToolbar = self.verticalToolbarEdge != nil
        RootSidebarCardMotionUpdater(
            motion: self.motion,
            presentation: self.presentation,
            isPresented: self.presentation.isPresented,
            layout: .init(
                openOffset: RootSidebarCardMotion.openOffset(
                    sidebarWidth: self.sidebarWidth,
                    isDrawerLayout: self.isDrawerLayout,
                    hasVerticalToolbar: hasVerticalToolbar,
                    reduceMotion: self.reduceMotion),
                animates: !self.reduceMotion,
                slidesLeft: (self.layoutDirection == .rightToLeft) != (self.verticalToolbarEdge == .leading),
                hasVerticalToolbar: hasVerticalToolbar,
                sidebarInset: self.isDrawerLayout ? 0 : self.sidebarWidth))
            .frame(width: 0, height: 0)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }
}

private struct RootSidebarCardMotionUpdater: UIViewRepresentable {
    let motion: RootSidebarCardMotion
    let presentation: RootSidebarPresentation
    let isPresented: Bool
    let layout: RootSidebarCardMotion.Layout

    func makeUIView(context _: Context) -> UIView {
        let view = UIView()
        view.isUserInteractionEnabled = false
        return view
    }

    func updateUIView(_: UIView, context: Context) {
        self.motion.update(
            presentation: self.presentation,
            isPresented: self.isPresented,
            layout: self.layout,
            animated: context.transaction.animation != nil && !context.transaction.disablesAnimations)
    }
}

final class RootSidebarCardContainerView: UIView {
    var onLayout: (() -> Void)?
    /// Width beside the leading safe area that a persistent sidebar underneath takes while it is open.
    var sidebarInset: (() -> CGFloat)?
    /// Where a sliding card is drawn while that is away from its views.
    var slidingFrame: (() -> CGRect?)?
    /// Whether a view stays in place on screen while the card slides.
    var staysInPlace: ((UIView) -> Bool)?
    weak var content: UIView?

    override func layoutSubviews() {
        super.layoutSubviews()
        self.onLayout?()
    }

    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        let hit = super.hitTest(point, with: event)
        if let slidingFrame = self.slidingFrame?() {
            // UIKit looks for views where the slide ends, so a touch on the card could reach a control that is
            // drawn elsewhere. The card takes that touch without passing it on.
            if let hit, self.staysInPlace?(hit) == true { return hit }
            return slidingFrame.contains(point) ? self : nil
        }
        guard let hit, hit !== self else { return nil }
        // While the sidebar slides open, the page still covers part of it and keeps those touches.
        let isEmpty = self.content?.isDescendant(of: hit) == true
        return isEmpty && self.isOverSidebar(point) ? nil : hit
    }

    private func isOverSidebar(_ point: CGPoint) -> Bool {
        let distanceFromLeading = self.effectiveUserInterfaceLayoutDirection == .rightToLeft
            ? self.bounds.maxX - self.safeAreaInsets.right - point.x
            : point.x - self.safeAreaInsets.left
        return distanceFromLeading < self.sidebarInset?() ?? 0
    }
}

@MainActor
final class RootSidebarCardMotion {
    struct Layout: Equatable {
        /// The card's distance from rest while the drawer is open; zero for a card that stays in place.
        var openOffset: CGFloat
        /// False with Reduce Motion: the card changes place without sliding.
        var animates: Bool
        var slidesLeft: Bool
        /// A card beside the iPhone Duo's vertical bar has no shade, edge or shadow, and its bar buttons stay
        /// at the screen edge.
        var hasVerticalToolbar: Bool
        /// Width at the leading edge that a persistent sidebar takes from the card while it is open.
        var sidebarInset: CGFloat = 0
    }

    struct Spring: Equatable {
        var stiffness: CGFloat
        var damping: CGFloat
        /// Fraction of the slide's distance per second, as `CASpringAnimation` expects.
        var initialVelocity: CGFloat
    }

    private struct BarSlide {
        var positions: [(view: UIView, x: CGFloat)]
        var distance: CGFloat
        var spring: Spring
    }

    private struct Style {
        var offset: CGFloat = 0
        var progress: CGFloat = 0
        var scrim: CGFloat = 0
        var shade: CGFloat = 0
        var edge: CGFloat = 0
    }

    static let cornerRadius: CGFloat = 52
    /// `RootTabs`' SwiftUI drawer spring: `.spring(response: 0.35, dampingFraction: 0.86)`.
    nonisolated static let response: CGFloat = 0.35
    nonisolated static let openingDampingRatio: CGFloat = 0.86
    /// A critically damped close lands where the drawer spring first reaches the leading edge.
    nonisolated static let closingResponse: CGFloat = 0.27
    /// The longest opening slide that may start at the full release speed.
    nonisolated static let fullSpeedDistance: CGFloat = 500
    /// A sliding card this close to its resting place takes touches as if it were there.
    private static let touchTolerance: CGFloat = 8
    private static let slideKey = "RootSidebarCardMotion.slide"
    private static let cornersKey = "RootSidebarCardMotion.corners"

    /// The covered card has to keep touching the vertical bar's screen edge, or iOS swaps its vertical bar
    /// for a horizontal one.
    static func openOffset(
        sidebarWidth: CGFloat,
        isDrawerLayout: Bool,
        hasVerticalToolbar: Bool,
        reduceMotion: Bool) -> CGFloat
    {
        guard isDrawerLayout, hasVerticalToolbar || !reduceMotion else { return 0 }
        return hasVerticalToolbar ? max(0, sidebarWidth - RootSideRail.coveredCardOverlap) : sidebarWidth
    }

    /// Opening keeps the drawer spring's bounce, and closing is critically damped. The release velocity is
    /// capped at the rate the spring decays, and lower for a long opening slide, whose bounce grows with its
    /// distance. An opening card then passes its resting place by less than the overlap it keeps with the
    /// iPhone Duo's vertical bar. A closing one never crosses the edge it rests on: past it, the sidebar shows
    /// on the other side and iOS drops the vertical bar.
    nonisolated static func spring(presenting: Bool, distance: CGFloat, releaseVelocity: CGFloat) -> Spring {
        let frequency = 2 * .pi / (presenting ? self.response : self.closingResponse)
        let dampingRatio = presenting ? self.openingDampingRatio : 1
        let initialVelocity = abs(distance) >= 1 ? releaseVelocity / distance : 0
        let speedLimit = presenting ? min(1, self.fullSpeedDistance / max(1, abs(distance))) : 1
        return Spring(
            stiffness: frequency * frequency,
            damping: 2 * dampingRatio * frequency,
            initialVelocity: min(initialVelocity, dampingRatio * frequency * speedLimit))
    }

    var onMove: (() -> Void)?
    var bars: (() -> [UIView])?
    var translation: CGFloat {
        self.cardView.transform.tx
    }

    private(set) lazy var containerView = self.makeContainer()
    private lazy var cardView = UIView()
    private lazy var scrimView = UIView()
    private lazy var shadowView = UIView()
    private lazy var clipView = UIView()
    private lazy var shadeView = UIView()
    private lazy var strokeView = UIView()

    private weak var presentation: RootSidebarPresentation?
    private var layout: Layout?
    private var isPresented = false
    private var isTracking = false
    private var grabbedOffset: CGFloat = 0
    private var grabbedCornerRadius: CGFloat = 0
    private var slideGeneration = 0
    private var barSlide: BarSlide?
    private var pinnedViews: [UIView] = []
    private var slideInterval: ChatScrollSignpost.SidebarDrawerInterval?

    func install(content: UIView) {
        content.frame = self.clipView.bounds
        content.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        self.clipView.insertSubview(content, at: 0)
        self.containerView.content = content
    }

    func update(presentation: RootSidebarPresentation, isPresented: Bool, layout: Layout, animated: Bool) {
        self.presentation = presentation
        let layoutChanged = layout != self.layout
        guard layoutChanged || isPresented != self.isPresented else { return }
        self.layout = layout
        if layoutChanged {
            self.snap(to: isPresented, settles: true)
        } else if self.isTracking {
            self.isPresented = isPresented
        } else if animated, layout.animates, layout.openOffset > 0 {
            self.slide(to: isPresented, releaseVelocity: 0)
        } else {
            // SwiftUI's own animation ends the transition of a card that stays in place.
            self.snap(to: isPresented, settles: layout.openOffset > 0)
        }
    }

    func track(dragOffset: CGFloat) {
        guard let layout, layout.openOffset > 0 else { return }
        let isGrab = !self.isTracking
        if isGrab {
            self.grabbedOffset = self.visibleOffset()
            self.grabbedCornerRadius = self.visibleCornerRadius()
            self.endSlide()
            self.isTracking = true
            self.presentation?.isTracking = true
        }
        let style = self.style(offset: min(max(0, self.grabbedOffset + dragOffset), layout.openOffset))
        self.apply(style)
        self.setCornerRadius(self.trackedCornerRadius(progress: style.progress))
        if isGrab, layout.hasVerticalToolbar {
            self.layoutBars()
        }
    }

    /// Where the card settles when a pan lets go. The distance a slide had already moved it from rest when the
    /// pan grabbed it counts too.
    func action(
        for intent: SidebarDrawerGesturePolicy.Intent,
        translation: CGFloat,
        velocity: CGFloat) -> SidebarDrawerGesturePolicy.Action
    {
        let travelBeforePan = self.grabbedOffset - self.restingOffset(self.isPresented)
        return SidebarDrawerGesturePolicy.action(
            for: intent,
            translation: travelBeforePan + translation,
            velocity: velocity)
    }

    func endTracking(isPresented: Bool, velocity: CGFloat) {
        guard self.isTracking else { return }
        let hasArrived = self.mirrored(self.translation) == self.restingOffset(isPresented)
        if self.layout?.animates == true, !hasArrived {
            self.isTracking = false
            self.slide(to: isPresented, releaseVelocity: velocity)
        } else {
            self.snap(to: isPresented, settles: true)
        }
    }

    private func snap(to isPresented: Bool, settles: Bool) {
        self.endSlide()
        self.isPresented = isPresented
        let offset = self.restingOffset(isPresented)
        self.apply(self.style(offset: offset))
        self.setCornerRadius(offset > 0 ? Self.cornerRadius : 0)
        // A SwiftUI update may be moving the card, and the presentation cannot change during one.
        let generation = self.slideGeneration
        Task { @MainActor [weak self] in
            guard let self, generation == self.slideGeneration else { return }
            self.isTracking = false
            if settles { self.settle() }
            self.endPresentationTracking()
        }
    }

    private func slide(to isPresented: Bool, releaseVelocity: CGFloat) {
        let from = self.style(offset: self.visibleOffset())
        let to = self.style(offset: self.restingOffset(isPresented))
        let cornerRadius = self.visibleCornerRadius()
        self.endSlide()
        self.isPresented = isPresented
        let generation = self.slideGeneration
        let spring = Self.spring(
            presenting: isPresented,
            distance: to.offset - from.offset,
            releaseVelocity: releaseVelocity)
        if self.layout?.hasVerticalToolbar == true {
            self.barSlide = BarSlide(
                positions: self.barPositions(),
                distance: self.mirrored(to.offset - from.offset),
                spring: spring)
            self.containerView.setNeedsLayout()
        }
        CATransaction.begin()
        CATransaction.setCompletionBlock { [weak self] in
            MainActor.assumeIsolated { self?.slideDidLand(generation) }
        }
        self.apply(to)
        self.animate(
            self.cardView,
            "transform.translation.x",
            self.mirrored(from.offset),
            self.mirrored(to.offset),
            spring)
        self.animate(self.scrimView, "opacity", from.scrim, to.scrim, spring)
        self.animate(self.shadeView, "opacity", from.shade, to.shade, spring)
        self.animate(self.shadowView, "opacity", from.edge, to.edge, spring)
        self.animate(self.strokeView, "opacity", from.edge, to.edge, spring)
        if isPresented {
            self.growCorners(from: cornerRadius)
        } else {
            self.squareCorners(from: cornerRadius, progress: from.progress, spring: spring)
        }
        CATransaction.commit()
        self.slideInterval = ChatScrollSignpost.beginSidebarDrawer()
    }

    private func slideDidLand(_ generation: Int) {
        guard generation == self.slideGeneration else { return }
        self.slideInterval?.end()
        self.slideInterval = nil
        self.settle()
        self.endPresentationTracking()
    }

    private func endPresentationTracking() {
        guard let presentation, presentation.isTracking else { return }
        presentation.isTracking = false
    }

    private func settle() {
        guard let presentation, presentation.isPresented == self.isPresented,
              presentation.isSettledPresented != self.isPresented
        else { return }
        presentation.isSettledPresented = self.isPresented
    }

    private func endSlide() {
        self.slideGeneration += 1
        self.slideInterval?.end()
        self.slideInterval = nil
        for view in [self.cardView, self.scrimView, self.shadeView, self.shadowView, self.strokeView] {
            view.layer.removeAnimation(forKey: Self.slideKey)
        }
        self.clipView.layer.removeAnimation(forKey: Self.cornersKey)
        self.strokeView.layer.removeAnimation(forKey: Self.cornersKey)
        self.barSlide = nil
        self.pinnedViews.forEach { $0.layer.removeAnimation(forKey: Self.slideKey) }
        self.pinnedViews = []
    }

    private func barPositions() -> [(view: UIView, x: CGFloat)] {
        var positions: [(view: UIView, x: CGFloat)] = []
        var pending = self.bars?() ?? []
        while let view = pending.popLast() {
            positions.append((view, view.convert(CGPoint.zero, to: self.cardView).x))
            pending += view.subviews
        }
        return positions
    }

    /// iOS keeps a vertical bar's buttons at the screen edge by moving them within the card, to where they
    /// belong once the slide has landed. Sliding them back by the distance the card still has to go keeps them
    /// still on screen meanwhile.
    private func pinBars() {
        guard let slide = self.barSlide else { return }
        self.barSlide = nil
        self.layoutBars()
        for (view, x) in slide.positions where view.isDescendant(of: self.cardView) {
            guard abs(view.convert(CGPoint.zero, to: self.cardView).x - x) > 1,
                  !self.pinnedViews.contains(where: { view.isDescendant(of: $0) })
            else { continue }
            self.pinnedViews.append(view)
            self.animate(view, "transform.translation.x", slide.distance, 0, slide.spring, isAdditive: true)
        }
    }

    /// Left alone, iOS moves a vertical bar's buttons one frame after the card. It places them when the
    /// navigation view, the bar and the bar's content lay out, in that order.
    private func layoutBars() {
        let bars = self.bars?() ?? []
        let navigationView = bars.first?.superview
        navigationView?.setNeedsLayout()
        for bar in bars {
            bar.setNeedsLayout()
            bar.subviews.forEach { $0.setNeedsLayout() }
        }
        navigationView?.layoutIfNeeded()
    }

    private func animate(
        _ view: UIView,
        _ keyPath: String,
        _ from: CGFloat,
        _ to: CGFloat,
        _ spring: Spring,
        isAdditive: Bool = false)
    {
        let animation = CASpringAnimation(keyPath: keyPath)
        animation.isAdditive = isAdditive
        animation.mass = 1
        animation.stiffness = spring.stiffness
        animation.damping = spring.damping
        animation.initialVelocity = spring.initialVelocity
        animation.fromValue = from
        animation.toValue = to
        animation.duration = animation.settlingDuration
        view.layer.add(animation, forKey: Self.slideKey)
    }

    private func growCorners(from current: CGFloat) {
        self.setCornerRadius(Self.cornerRadius)
        guard current < Self.cornerRadius else { return }
        let animation = CABasicAnimation(keyPath: "cornerRadius")
        animation.fromValue = current
        animation.toValue = Self.cornerRadius
        animation.duration = Self.response / 3
        animation.timingFunction = CAMediaTimingFunction(name: .easeOut)
        self.clipView.layer.add(animation, forKey: Self.cornersKey)
        self.strokeView.layer.add(animation, forKey: Self.cornersKey)
    }

    /// Squares the corners over the last third of a close, as a drag does. The values follow the critically
    /// damped slide, so the sidebar never shows through a round corner that then disappears in one frame.
    private func squareCorners(from current: CGFloat, progress: CGFloat, spring: Spring) {
        self.setCornerRadius(0)
        guard current > 0, progress > 0,
              let slide = self.cardView.layer.animation(forKey: Self.slideKey)
        else { return }
        let frequency = spring.stiffness.squareRoot()
        let steps = 60
        let animation = CAKeyframeAnimation(keyPath: "cornerRadius")
        animation.values = (0...steps).map { step in
            let time = CGFloat(slide.duration) * CGFloat(step) / CGFloat(steps)
            let remaining = progress * (1 + (frequency - spring.initialVelocity) * time) * exp(-frequency * time)
            return current * min(1, 3 * remaining) / min(1, 3 * progress)
        }
        animation.duration = slide.duration
        self.clipView.layer.add(animation, forKey: Self.cornersKey)
        self.strokeView.layer.add(animation, forKey: Self.cornersKey)
    }

    /// The corners round over the first third of the travel.
    private static func cornerRadius(progress: CGFloat) -> CGFloat {
        self.cornerRadius * min(1, progress * 3)
    }

    /// A pan that grabs a sliding card starts from the corners it shows, and both ends of the travel keep
    /// their usual radius.
    private func trackedCornerRadius(progress: CGFloat) -> CGFloat {
        let grabbed = self.style(offset: self.grabbedOffset).progress
        let usual = Self.cornerRadius(progress: progress)
        if progress < grabbed {
            return self.grabbedCornerRadius * usual / Self.cornerRadius(progress: grabbed)
        }
        let difference = self.grabbedCornerRadius - Self.cornerRadius(progress: grabbed)
        let remaining = grabbed < 1 ? (1 - progress) / (1 - grabbed) : 1
        return min(Self.cornerRadius, usual + difference * remaining)
    }

    private func visibleCornerRadius() -> CGFloat {
        let layer = self.clipView.layer
        return (layer.presentation() ?? layer).cornerRadius
    }

    private func visibleOffset() -> CGFloat {
        let layer = self.cardView.layer
        return self.mirrored((layer.presentation() ?? layer).affineTransform().tx)
    }

    private func slidingFrame() -> CGRect? {
        guard self.cardView.layer.animation(forKey: Self.slideKey) != nil else { return nil }
        let distance = self.mirrored(self.visibleOffset()) - self.translation
        return abs(distance) > Self.touchTolerance ? self.cardView.frame.offsetBy(dx: distance, dy: 0) : nil
    }

    private func restingOffset(_ isPresented: Bool) -> CGFloat {
        isPresented ? self.layout?.openOffset ?? 0 : 0
    }

    private func mirrored(_ distance: CGFloat) -> CGFloat {
        self.layout?.slidesLeft == true ? -distance : distance
    }

    private func style(offset: CGFloat) -> Style {
        guard let layout, layout.openOffset > 0 else { return Style() }
        let progress = min(1, max(0, offset / layout.openOffset))
        let isDark = self.containerView.traitCollection.userInterfaceStyle == .dark
        let depth = layout.hasVerticalToolbar ? 0 : progress
        return Style(
            offset: offset,
            progress: progress,
            scrim: layout.animates ? (isDark ? 0.24 : 0.14) * (1 - progress) : 0,
            shade: 0.24 * depth,
            edge: depth)
    }

    private func apply(_ style: Style) {
        self.cardView.transform = CGAffineTransform(translationX: self.mirrored(style.offset), y: 0)
        self.onMove?()
        self.scrimView.alpha = style.scrim
        self.shadeView.alpha = style.shade
        self.shadowView.alpha = style.edge
        self.strokeView.alpha = style.edge
    }

    private func setCornerRadius(_ radius: CGFloat) {
        self.clipView.layer.cornerRadius = radius
        self.strokeView.layer.cornerRadius = radius
    }

    private func restyle() {
        self.restyleStroke(self.containerView)
        self.containerView.setNeedsLayout()
        guard !self.isTracking, self.cardView.layer.animation(forKey: Self.slideKey) == nil else { return }
        self.apply(self.style(offset: self.restingOffset(self.isPresented)))
    }

    private func restyleStroke(_ container: UIView) {
        self.strokeView.isHidden = container.traitCollection.userInterfaceStyle != .dark
        self.strokeView.layer.borderWidth = 1 / max(1, container.traitCollection.displayScale)
    }

    private func layoutViews() {
        let bounds = self.containerView.bounds
        self.scrimView.frame = bounds
        let cardBounds = CGRect(origin: .zero, size: bounds.size)
        self.cardView.bounds = cardBounds
        self.cardView.center = CGPoint(x: bounds.midX, y: bounds.midY)
        self.clipView.frame = cardBounds
        self.shadeView.frame = cardBounds
        // Centered on the card's edge, like a SwiftUI stroke of the clip shape.
        let hairline = self.strokeView.layer.borderWidth / 2
        self.strokeView.frame = cardBounds.insetBy(dx: -hairline, dy: -hairline)
        if self.shadowView.frame != cardBounds {
            self.shadowView.frame = cardBounds
            self.shadowView.layer.shadowPath = UIBezierPath(
                roundedRect: cardBounds,
                cornerRadius: Self.cornerRadius).cgPath
        }
        self.pinBars()
    }

    private func makeContainer() -> RootSidebarCardContainerView {
        let container = RootSidebarCardContainerView()
        container.backgroundColor = .clear

        self.scrimView.backgroundColor = .black
        self.scrimView.alpha = 0
        self.scrimView.isUserInteractionEnabled = false

        self.shadowView.isUserInteractionEnabled = false
        self.shadowView.alpha = 0
        self.shadowView.layer.shadowColor = UIColor.black.cgColor
        self.shadowView.layer.shadowOpacity = 0.14
        self.shadowView.layer.shadowRadius = 14
        self.shadowView.layer.shadowOffset = CGSize(width: -4, height: 0)

        self.clipView.clipsToBounds = true
        self.clipView.layer.cornerCurve = .continuous

        self.shadeView.backgroundColor = OpenClawIOSBrand.canvas
        self.shadeView.alpha = 0
        self.shadeView.isUserInteractionEnabled = false

        self.strokeView.isUserInteractionEnabled = false
        self.strokeView.alpha = 0
        self.strokeView.layer.cornerCurve = .continuous
        self.strokeView.layer.borderColor = UIColor.white.withAlphaComponent(0.12).cgColor

        self.cardView.addSubview(self.shadowView)
        self.cardView.addSubview(self.clipView)
        self.cardView.addSubview(self.strokeView)
        self.clipView.addSubview(self.shadeView)
        container.addSubview(self.scrimView)
        container.addSubview(self.cardView)

        container.onLayout = { [weak self] in self?.layoutViews() }
        container.sidebarInset = { [weak self] in
            guard let self, self.isPresented else { return 0 }
            return self.layout?.sidebarInset ?? 0
        }
        container.slidingFrame = { [weak self] in self?.slidingFrame() }
        container.staysInPlace = { [weak self] view in
            self?.pinnedViews.contains { view.isDescendant(of: $0) } == true
        }
        let traits: [UITrait] = [UITraitUserInterfaceStyle.self, UITraitDisplayScale.self]
        container.registerForTraitChanges(traits) { [weak self] (_: RootSidebarCardContainerView, _) in
            self?.restyle()
        }
        self.restyleStroke(container)
        return container
    }
}
