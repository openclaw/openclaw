import OpenClawChatUI
import SwiftUI

/// The swipe-up preview at the top of Settings > Chat: a small chat whose transcript a finger pulls up
/// past the last message, the ring above the composer filling, then the destination rising into place
/// the way it does in the app. With several destinations it moves to the next one on every loop.
struct ChatEndPullPreview: View {
    static let period: TimeInterval = 4.2
    /// The Reduce Motion frame: pulled past the threshold, the ring full and the destination named.
    static let stillTime: TimeInterval = 1.75

    let destinations: [ChatEndPullShortcut]
    let avatar: UIImage?
    let userAccent: Color

    var body: some View {
        SettingsFeaturePreview(
            stillTime: Self.stillTime,
            restartKey: self.destinations,
            accessibilityLabel: self.accessibilityLabel)
        { time in
            let destinations = self.destinations.isEmpty ? [ChatEndPullShortcut.sessions] : self.destinations
            let index = Int(time / Self.period) % destinations.count
            ChatEndPullPreviewScreen(
                destination: destinations[index],
                phase: ChatEndPullPreviewPhase(
                    time: time.truncatingRemainder(dividingBy: Self.period),
                    opensInPlace: destinations[index].opensInPlace),
                avatar: self.avatar,
                userAccent: self.userAccent)
        }
    }

    private var accessibilityLabel: Text {
        guard self.destinations.count == 1, let only = self.destinations.first else {
            return Text("Preview of the swipe up shortcut.")
        }
        let format = String(localized: "Preview of the swipe up shortcut: %@.")
        return Text(String(format: format, only.title))
    }
}

/// Where one loop is: the pull, the release and the destination, each as a 0…1 value.
/// `exit` is the chat lifting and fading after the release; `reveal` is the destination coming in.
struct ChatEndPullPreviewPhase: Equatable {
    var pull: CGFloat = 0
    var showsRing = false
    var reachedThreshold = false
    var finger: CGFloat = 0
    var fingerTravel: CGFloat = 0
    var exit: CGFloat = 0
    var reveal: CGFloat = 0
    /// The loop going back to the start: a plain fade, so the preview never shows the movement reversed.
    var isResetting = false

    init(time t: TimeInterval, opensInPlace: Bool = true) {
        func progress(_ start: TimeInterval, _ end: TimeInterval) -> CGFloat {
            CGFloat(min(max((t - start) / (end - start), 0), 1))
        }
        func ease(_ x: CGFloat) -> CGFloat {
            x * x * (3 - 2 * x)
        }
        // Fast start, slow finish, like the app's spring without bounce.
        func out(_ x: CGFloat) -> CGFloat {
            1 - pow(1 - x, 3)
        }
        let pullIn = ease(progress(0.5, 1.6))
        let settle = ease(progress(1.9, 2.25))
        self.pull = t < 1.9 ? pullIn : 1 - settle
        self.showsRing = t >= 0.5 && t < 1.9
        self.reachedThreshold = t >= 1.6 && t < 1.9
        self.finger = t < 1.9 ? ease(progress(0.35, 0.55)) : 1 - ease(progress(1.9, 2.05))
        self.fingerTravel = pullIn
        // The same beats as the app: the chat leaves first, then the destination rises in.
        // A sheet takes a little longer, as it does in the app.
        let reset = 1 - ease(progress(3.6, 3.95))
        self.exit = t < 3.6 ? out(progress(1.9, 2.0)) : reset
        self.reveal = t < 3.6
            ? (opensInPlace ? out(progress(2.0, 2.26)) : out(progress(1.92, 2.34)))
            : reset
        self.isResetting = t >= 3.6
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
    /// A little larger than the app's 8 and 14 points so the direction reads on a small screen.
    private static let exitLift: CGFloat = -10
    private static let entryRise: CGFloat = 18

    var body: some View {
        let size = Self.size
        ZStack(alignment: .top) {
            if self.destination.opensInPlace {
                // Everything moves up, with the finger: the chat lifts as it fades, the page rises in.
                self.chat
                    .offset(y: self.phase.isResetting ? 0 : Self.exitLift * self.phase.exit)
                    .opacity(1 - self.phase.exit)
                self.page
                    .offset(y: self.phase.isResetting ? 0 : Self.entryRise * (1 - self.phase.reveal))
                    .opacity(self.phase.reveal)
            } else {
                self.chat
                Color.black.opacity(0.18 * self.phase.reveal)
                self.sheet
                    .frame(maxHeight: .infinity, alignment: .bottom)
                    .offset(y: size.height * (1 - self.phase.reveal))
                    .opacity(self.phase.reveal > 0 ? 1 : 0)
            }
        }
        .frame(width: size.width, height: size.height)
        .background(self.screenColor)
        .clipShape(RoundedRectangle(cornerRadius: 24, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 24, style: .continuous)
                .strokeBorder(OpenClawBrand.border, lineWidth: 1)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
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
        .overlay(alignment: .bottom) { self.fingerDot }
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
            let reached = self.phase.reachedThreshold
            VStack(spacing: 3) {
                ZStack {
                    Circle().stroke(OpenClawBrand.textTertiary.opacity(0.3), lineWidth: 1.8)
                    Circle()
                        .trim(from: 0, to: self.phase.pull)
                        .stroke(OpenClawBrand.accent, style: StrokeStyle(lineWidth: 1.8, lineCap: .round))
                        .rotationEffect(.degrees(-90))
                    Image(systemName: self.destination.systemImage)
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(reached ? OpenClawBrand.textStrong : OpenClawBrand.textSecondary)
                }
                .frame(width: Self.ringDiameter, height: Self.ringDiameter)
                .scaleEffect(reached ? 1.1 : 0.85 + 0.15 * self.phase.pull)
                Text(verbatim: self.destination.title)
                    .font(OpenClawType.caption2SemiBold)
                    .foregroundStyle(reached ? OpenClawBrand.textStrong : OpenClawBrand.textSecondary)
                    .lineLimit(1)
                    .fixedSize()
            }
            .opacity(min(1, self.phase.pull * 3))
        }
    }

    private var fingerDot: some View {
        Circle()
            .fill(Color.primary.opacity(0.16))
            .overlay(Circle().strokeBorder(Color.primary.opacity(0.28), lineWidth: 1))
            .frame(width: 28, height: 28)
            .offset(y: -58 - 46 * self.phase.fingerTravel)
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
            case .switchConnection:
                EmptyView()
            }
            Spacer(minLength: 0)
            if self.destination == .mainChat {
                self.composer
            }
        }
        .frame(width: Self.size.width, height: Self.size.height)
        .background(self.screenColor)
    }

    /// Switch connection opens a short list in a sheet.
    private var sheet: some View {
        VStack(spacing: 0) {
            Capsule().fill(OpenClawBrand.textTertiary.opacity(0.5)).frame(width: 24, height: 3)
                .padding(.top, 6)
            self.connectionSheetContent
            Spacer(minLength: 10)
        }
        .frame(width: Self.size.width, height: 128)
        .background(self.sheetColor, in: UnevenRoundedRectangle(topLeadingRadius: 16, topTrailingRadius: 16))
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

    private var connectionSheetContent: some View {
        VStack(spacing: 0) {
            Text(String(localized: "Connections"))
                .font(OpenClawType.caption2SemiBold)
                .foregroundStyle(OpenClawBrand.textStrong)
                .padding(.top, 6)
                .padding(.bottom, 4)
            ForEach(0..<3, id: \.self) { row in
                HStack(spacing: 8) {
                    VStack(alignment: .leading, spacing: 3) {
                        self.bar(width: [72, 58, 80][row])
                        self.bar(width: [44, 52, 38][row], opacity: 0.25)
                    }
                    Spacer()
                    if row == 0 {
                        Image(systemName: "checkmark")
                            .font(.system(size: 9, weight: .bold))
                            .foregroundStyle(OpenClawBrand.textStrong)
                    }
                }
                .padding(.horizontal, 14)
                .frame(height: 26)
            }
        }
    }

    private var groupColor: Color {
        self.colorScheme == .dark ? OpenClawBrand.surfaceMuted : Color(uiColor: .secondarySystemBackground)
    }

    private var sheetColor: Color {
        self.colorScheme == .dark ? OpenClawBrand.surfaceRaised : Color(uiColor: .secondarySystemBackground)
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
                Circle().fill(OpenClawBrand.carapaceElevated)
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
    }
}
