import OpenClawChatUI
import SwiftUI

/// The swipe-up preview at the top of Settings > Chat: a small chat whose transcript a finger pulls up
/// past the last message, the ring above the composer filling, then the destination rising from below
/// and covering the chat as the finger lets go. It plays once and rests with the ring full.
struct ChatEndPullPreview: View {
    /// One run: the pull, the destination opening, and the destination lowering back to the resting frame.
    static let duration: TimeInterval = ChatEndPullPreviewPhase.end
    /// The resting frame, also the Reduce Motion frame: pulled past the threshold, the ring full and the
    /// destination named.
    static let stillTime: TimeInterval = 1.85

    let destination: ChatEndPullShortcut
    /// Off, the preview rests until it is tapped; turning the shortcut on plays it.
    let isEnabled: Bool
    let avatar: UIImage?
    let userAccent: Color

    var body: some View {
        SettingsFeaturePreview(
            duration: Self.duration,
            finalTime: Self.stillTime,
            autoplay: self.isEnabled,
            replayKey: [AnyHashable(self.destination), AnyHashable(self.isEnabled)])
        { time in
            ChatEndPullPreviewScreen(
                destination: self.destination,
                phase: ChatEndPullPreviewPhase(time: time),
                avatar: self.avatar,
                userAccent: self.userAccent)
        }
    }
}

/// Where one loop is: the pull, the release and the destination, each as a 0…1 value.
/// `exit` is the chat moving up out of the way; `reveal` is the destination rising from below.
struct ChatEndPullPreviewPhase: Equatable {
    /// When the finger lets go, after a short hold with the ring full.
    static let release: TimeInterval = 1.95

    var pull: CGFloat = 0
    var showsRing = false
    var reachedThreshold = false
    /// A short bump when the ring fills, standing in for the haptic tap.
    var thresholdPulse: CGFloat = 0
    /// 0 → 1 as the full ring grows a little and stays that size.
    var thresholdSettle: CGFloat = 0
    var ringOpacity: CGFloat = 0
    var finger: CGFloat = 0
    var fingerTravel: CGFloat = 0
    /// 1 as the finger lands, easing to 0 once it rests on the glass.
    var fingerPress: CGFloat = 0
    /// The finger carrying on upward as it lets go.
    var fingerLift: CGFloat = 0
    var exit: CGFloat = 0
    var reveal: CGFloat = 0
    /// The end of the run: the destination lowers back over the chat, which waits with the ring full.
    var isResetting = false
    /// When the run ends on the resting frame.
    static let end: TimeInterval = 4.0

    init(time t: TimeInterval) {
        func progress(_ start: TimeInterval, _ end: TimeInterval) -> CGFloat {
            CGFloat(min(max((t - start) / (end - start), 0), 1))
        }
        func ease(_ x: CGFloat) -> CGFloat {
            x * x * (3 - 2 * x)
        }
        func out(_ x: CGFloat) -> CGFloat {
            1 - pow(1 - x, 3)
        }
        // A critically damped spring without bounce, settled in under half a second.
        func spring(_ elapsed: TimeInterval) -> CGFloat {
            let duration = 0.45
            guard elapsed > 0 else { return 0 }
            guard elapsed < duration else { return 1 }
            func curve(_ x: Double) -> Double {
                let omega = 18.0
                return 1 - (1 + omega * x) * exp(-omega * x)
            }
            return CGFloat(curve(elapsed) / curve(duration))
        }

        let release = Self.release
        if t >= 3.6 {
            // The destination lowers out of the way, and the chat settles back with the ring full and
            // the finger on the glass: the resting frame.
            let lower = progress(3.6, Self.end)
            self.isResetting = true
            self.reveal = 1 - lower * lower * lower
            self.exit = self.reveal
            self.pull = 1
            self.showsRing = true
            self.ringOpacity = 1
            self.reachedThreshold = true
            self.thresholdSettle = 1
            self.fingerTravel = 1
            self.finger = ease(progress(3.85, Self.end))
            return
        }

        let pullIn = ease(progress(0.5, 1.6))
        if t < release {
            self.pull = pullIn
            self.showsRing = t >= 0.5
            self.ringOpacity = min(1, pullIn * 3)
            self.reachedThreshold = t >= 1.6
            self.thresholdPulse = sin(.pi * progress(1.6, 1.78))
            self.thresholdSettle = ease(progress(1.6, 1.78))
            let landing = ease(progress(0.35, 0.55))
            self.finger = landing
            self.fingerPress = 1 - landing
            self.fingerTravel = pullIn
            return
        }

        // Released: the finger carries on upward and lifts off while the destination follows it up.
        // The chat, ring and all, moves up and darkens as the new screen covers it.
        let rise = spring(t - release)
        self.fingerTravel = 1
        self.fingerLift = out(progress(release, release + 0.22))
        self.finger = 1 - self.fingerLift
        self.exit = rise
        self.reveal = rise
        self.pull = 1
        self.showsRing = rise < 1
        self.ringOpacity = 1
        self.reachedThreshold = true
        self.thresholdSettle = 1
    }
}

private struct ChatEndPullPreviewScreen: View {
    @Environment(\.colorScheme) private var colorScheme
    let destination: ChatEndPullShortcut
    let phase: ChatEndPullPreviewPhase
    let avatar: UIImage?
    let userAccent: Color

    private static let size = CGSize(width: 176, height: 196)
    private static let ringDiameter: CGFloat = 24
    /// How far the chat moves up while the destination covers it, as in a push.
    private static let exitParallax: CGFloat = 0.25

    var body: some View {
        let size = Self.size
        ZStack(alignment: .top) {
            self.chat
                .offset(y: -size.height * Self.exitParallax * self.phase.exit)
                .overlay { Color.black.opacity(self.dimming * self.phase.exit) }
            self.risingPage
                .offset(y: size.height * (1 - self.phase.reveal))
                .opacity(self.phase.reveal > 0 ? 1 : 0)
        }
        .frame(width: size.width, height: size.height)
        .overlay(alignment: .bottom) { self.fingerDot }
        .background(self.screenColor)
        .clipShape(RoundedRectangle(cornerRadius: 24, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 24, style: .continuous)
                .strokeBorder(OpenClawBrand.border, lineWidth: 1)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    /// The chat darkens under the new screen; dark mode needs more for the edge to read.
    private var dimming: CGFloat {
        self.colorScheme == .dark ? 0.45 : 0.1
    }

    /// While it moves, the new screen has rounded top corners and a hairline edge, like a card coming up;
    /// both are gone once it is in place.
    private var risingPage: some View {
        let lift = 1 - self.phase.reveal
        let shape = UnevenRoundedRectangle(topLeadingRadius: 18 * lift, topTrailingRadius: 18 * lift)
        return self.page
            .clipShape(shape)
            .overlay { shape.stroke(OpenClawBrand.border, lineWidth: 1).opacity(lift > 0.02 ? 1 : 0) }
            .shadow(
                color: .black.opacity(self.colorScheme == .dark ? 0.35 : 0.08),
                radius: self.colorScheme == .dark ? 10 : 8,
                y: self.colorScheme == .dark ? -2 : -1)
    }

    private var screenColor: Color {
        self.colorScheme == .dark ? OpenClawBrand.canvas : Color(uiColor: .systemBackground)
    }

    // MARK: Chat

    private var chat: some View {
        VStack(spacing: 0) {
            self.avatarBadge(size: 22)
                .padding(.top, 10)
            VStack(alignment: .leading, spacing: 9) {
                self.lines([118, 96, 70])
                HStack {
                    Spacer()
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(self.userAccent)
                        .frame(width: 78, height: 18)
                }
                self.lines([124, 104, 116, 52])
            }
            .padding(.horizontal, 14)
            .padding(.top, 14)
            .offset(y: -30 * self.phase.pull)
            Spacer(minLength: 0)
            ZStack(alignment: .bottom) {
                self.ring
                    .padding(.bottom, 30)
                self.composer
            }
        }
        .frame(width: Self.size.width, height: Self.size.height)
        .background(self.screenColor)
    }

    private var composer: some View {
        Capsule()
            .strokeBorder(OpenClawBrand.border, lineWidth: 1)
            .frame(height: 22)
            .padding(.horizontal, 10)
            .padding(.bottom, 10)
    }

    @ViewBuilder
    private var ring: some View {
        if self.phase.showsRing {
            // The chat's ring at this scale: a thin neutral track, the fill darkening only past the threshold.
            let reached = self.phase.reachedThreshold
            let ink = reached ? OpenClawBrand.textStrong.opacity(0.85) : OpenClawBrand.textSecondary
            VStack(spacing: 4) {
                ZStack {
                    Circle().stroke(Color.primary.opacity(self.colorScheme == .dark ? 0.18 : 0.12), lineWidth: 1.4)
                    Circle()
                        .trim(from: 0, to: self.phase.pull)
                        .stroke(ink, style: StrokeStyle(lineWidth: 1.4, lineCap: .round))
                        .rotationEffect(.degrees(-90))
                    Image(systemName: self.destination.systemImage)
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(ink)
                }
                .frame(width: Self.ringDiameter, height: Self.ringDiameter)
                .scaleEffect(reached
                    ? 1 + 0.04 * self.phase.thresholdSettle + 0.06 * self.phase.thresholdPulse
                    : 0.92 + 0.08 * self.phase.pull)
                Text(verbatim: self.destination.title)
                    .font(OpenClawType.caption2)
                    .foregroundStyle(OpenClawBrand.textSecondary)
                    .lineLimit(1)
                    .fixedSize()
            }
            .opacity(self.phase.ringOpacity)
        }
    }

    private var fingerDot: some View {
        Circle()
            .fill(Color.primary.opacity(0.16))
            .overlay(Circle().strokeBorder(Color.primary.opacity(0.28), lineWidth: 1))
            .frame(width: 28, height: 28)
            .scaleEffect(1 + 0.2 * self.phase.fingerPress - 0.12 * self.phase.fingerLift)
            .offset(y: -58 - 46 * self.phase.fingerTravel - 22 * self.phase.fingerLift)
            .opacity(self.phase.finger)
    }

    // MARK: Destinations

    private var page: some View {
        VStack(alignment: .leading, spacing: 0) {
            switch self.destination {
            case .sessions:
                self.pageTitle(self.destination.title)
                ForEach(0..<4, id: \.self) { row in
                    HStack(spacing: 8) {
                        Circle().fill(OpenClawBrand.selection).frame(width: 14, height: 14)
                        VStack(alignment: .leading, spacing: 4) {
                            self.bar(width: [92, 74, 104, 66][row])
                            self.bar(width: [58, 80, 44, 70][row], opacity: 0.25)
                        }
                    }
                    .padding(.vertical, 7)
                }
                .padding(.horizontal, 14)
            case .mainChat:
                VStack(spacing: 0) {
                    self.avatarBadge(size: 22).padding(.top, 10)
                    VStack(alignment: .leading, spacing: 9) {
                        self.lines([110, 128, 84])
                        HStack {
                            Spacer()
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .fill(self.userAccent)
                                .frame(width: 64, height: 18)
                        }
                        self.lines([100, 70])
                    }
                    .padding(.horizontal, 14)
                    .padding(.top, 14)
                }
                .frame(maxWidth: .infinity)
            case .chatInfo:
                self.infoPageContent
            case .newChat:
                self.newChatContent
            }
            Spacer(minLength: 0)
            if self.destination == .mainChat || self.destination == .newChat {
                self.composer
            }
        }
        .frame(width: Self.size.width, height: Self.size.height)
        .background(self.screenColor)
    }

    /// An empty chat with the same agent: its portrait and name, nothing sent yet.
    private var newChatContent: some View {
        VStack(spacing: 8) {
            self.avatarBadge(size: 34).padding(.top, 44)
            self.bar(width: 58, height: 6)
            self.bar(width: 86, opacity: 0.25)
        }
        .frame(maxWidth: .infinity)
    }

    /// The info page, with the agent's portrait centered.
    private var infoPageContent: some View {
        VStack(spacing: 8) {
            self.avatarBadge(size: 44).padding(.top, 18)
            self.bar(width: 64, height: 7)
            VStack(spacing: 0) {
                ForEach(0..<3, id: \.self) { row in
                    HStack {
                        self.bar(width: [70, 54, 82][row])
                        Spacer()
                    }
                    .padding(.horizontal, 10)
                    .frame(height: 24)
                }
            }
            .background(self.groupColor, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .padding(.horizontal, 12)
            .padding(.top, 6)
        }
        .frame(maxWidth: .infinity)
    }

    private var groupColor: Color {
        self.colorScheme == .dark ? OpenClawBrand.surfaceMuted : Color(uiColor: .secondarySystemBackground)
    }

    // MARK: Pieces

    private func pageTitle(_ title: String) -> some View {
        Text(verbatim: title)
            .font(OpenClawType.footnoteSemiBold)
            .foregroundStyle(OpenClawBrand.textStrong)
            .frame(maxWidth: .infinity)
            .padding(.top, 12)
            .padding(.bottom, 6)
    }

    private func lines(_ widths: [CGFloat]) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            ForEach(Array(widths.enumerated()), id: \.offset) { _, width in
                self.bar(width: width)
            }
        }
    }

    private func bar(width: CGFloat, height: CGFloat = 5, opacity: Double = 0.45) -> some View {
        Capsule()
            .fill(OpenClawBrand.textTertiary.opacity(opacity))
            .frame(width: width, height: height)
    }

    private func avatarBadge(size: CGFloat) -> some View {
        Group {
            if let avatar {
                Image(uiImage: avatar).resizable().scaledToFill()
            } else {
                Circle().fill(OpenClawBrand.textTertiary.opacity(0.35))
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
    }
}
