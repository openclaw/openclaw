import SwiftUI
import UIKit

/// Colors of the Live Activity. Only the status mark uses color: amber, green and red.
enum OpenClawActivityPalette {
    static let ink = Color.white
    static let ink2 = Color(red: 235 / 255, green: 235 / 255, blue: 245 / 255).opacity(0.62)
    static let ink3 = Color(red: 235 / 255, green: 235 / 255, blue: 245 / 255).opacity(0.36)
    static let fill = Color.white.opacity(0.15)
    static let amber = Color(red: 245 / 255, green: 158 / 255, blue: 11 / 255)
    static let green = Color(red: 48 / 255, green: 209 / 255, blue: 88 / 255)
    static let red = Color(red: 255 / 255, green: 90 / 255, blue: 79 / 255)
    static let avatarFill = Color(red: 28 / 255, green: 28 / 255, blue: 30 / 255)
    /// Lock Screen card: dark glass, so white text reads on any wallpaper.
    static let lockBackground = Color(red: 24 / 255, green: 24 / 255, blue: 27 / 255).opacity(0.72)

    static func tone(_ tone: OpenClawActivityPresentation.Tone) -> Color {
        switch tone {
        case .amber: self.amber
        case .green: self.green
        case .red: self.red
        }
    }
}

/// Sizes measured from Apple's published Live Activity dimensions.
enum OpenClawActivityMetrics {
    static let compactAvatar: CGFloat = 24
    static let compactMark: CGFloat = 24
    static let expandedAvatar: CGFloat = 28
    static let indicator: CGFloat = 16
    static let lineHeight: CGFloat = 24
    static let buttonHeight: CGFloat = 40
    static let callButton: CGFloat = 44
}

// MARK: - Atoms

struct OpenClawActivityAvatar: View {
    var image: UIImage?
    var badge: String
    var size: CGFloat
    var dims = false
    var tone: OpenClawActivityPresentation.Tone?
    /// The color around the tone dot, so it reads as cut out of the avatar.
    var cutout: Color = .black

    var body: some View {
        ZStack {
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFill()
            } else {
                OpenClawActivityPalette.avatarFill
                Text(verbatim: self.badge)
                    .font(OpenClawActivityType.badge(size: self.size * 0.42))
                    .foregroundStyle(OpenClawActivityPalette.ink)
                    .minimumScaleFactor(0.5)
                    .lineLimit(1)
                    .padding(self.size * 0.12)
            }
        }
        .frame(width: self.size, height: self.size)
        .clipShape(Circle())
        .overlay(Circle().strokeBorder(Color.white.opacity(0.2), lineWidth: 0.5))
        .grayscale(self.dims ? 1 : 0)
        .opacity(self.dims ? 0.72 : 1)
        .overlay(alignment: .topTrailing) {
            if let tone {
                Circle()
                    .fill(OpenClawActivityPalette.tone(tone))
                    .frame(width: 9, height: 9)
                    .background(Circle().fill(self.cutout).padding(-2))
                    .offset(x: 1.5, y: -1.5)
            }
        }
        .accessibilityHidden(true)
    }
}

/// Three dots for work in the compact island. They hop in a wave each time `wave` changes.
struct OpenClawActivityDots: View {
    var wave = 0
    var animates = false
    @State private var lifted = [false, false, false]

    var body: some View {
        HStack(spacing: 3) {
            ForEach(0..<3, id: \.self) { index in
                Circle()
                    .fill(OpenClawActivityPalette.ink)
                    .frame(width: 4.5, height: 4.5)
                    .offset(y: self.lifted[index] ? -4.5 : 0)
            }
        }
        .onChange(of: self.wave) { _, _ in
            guard self.animates else { return }
            for index in 0..<3 {
                let delay = Double(index) * 0.11
                withAnimation(.timingCurve(0.3, 0, 0.3, 1, duration: 0.21).delay(delay)) {
                    self.lifted[index] = true
                }
                withAnimation(.timingCurve(0.3, 0, 0.3, 1, duration: 0.29).delay(delay + 0.21)) {
                    self.lifted[index] = false
                }
            }
        }
    }
}

/// Audio bars. The heights follow the real levels the app sends.
struct OpenClawActivityWave: View {
    var samples: [Double]
    var muted = false
    var loud = false

    var body: some View {
        HStack(spacing: 2) {
            ForEach(Array(self.heights.enumerated()), id: \.offset) { _, height in
                Capsule()
                    .fill(self.muted ? OpenClawActivityPalette.ink3 : OpenClawActivityPalette.ink)
                    .frame(width: 2.5, height: height)
            }
        }
        .frame(height: 16)
        .animation(.easeOut(duration: 0.32), value: self.heights)
    }

    private var heights: [CGFloat] {
        if self.muted { return [4, 4, 4, 4] }
        let recent = Array(self.samples.suffix(4))
        guard recent.count == 4 else { return self.loud ? [11, 16, 13, 8] : [7, 13, 9, 15] }
        return recent.map { 4 + CGFloat(min(max($0, 0), 1)) * 12 }
    }
}

/// The chat's progress arc: a faint ring with one bright third.
struct OpenClawActivityArc: View {
    var size: CGFloat = OpenClawActivityMetrics.indicator
    var spins = false
    @State private var angle = Angle.degrees(-90)

    var body: some View {
        let line = self.size / 8
        ZStack {
            Circle()
                .stroke(Color.white.opacity(0.26), lineWidth: line)
            Circle()
                .trim(from: 0, to: 0.245)
                .stroke(OpenClawActivityPalette.ink, style: StrokeStyle(lineWidth: line, lineCap: .round))
                .rotationEffect(self.angle)
        }
        .padding(line)
        .frame(width: self.size, height: self.size)
        .onAppear {
            guard self.spins else { return }
            withAnimation(.linear(duration: 1).repeatForever(autoreverses: false)) {
                self.angle = .degrees(270)
            }
        }
    }
}

struct OpenClawActivityIndicatorView: View {
    var indicator: OpenClawActivityPresentation.Indicator
    var samples: [Double] = []
    var spins = false

    var body: some View {
        Group {
            switch self.indicator {
            case .arc:
                OpenClawActivityArc(spins: self.spins)
            case .done:
                Image(systemName: "checkmark")
                    .font(OpenClawActivityType.symbol(size: 11, weight: .bold))
                    .foregroundStyle(OpenClawActivityPalette.ink2)
            case .upcoming:
                Circle()
                    .stroke(
                        OpenClawActivityPalette.ink2,
                        style: StrokeStyle(lineWidth: 1.5, dash: [2.7, 2.012]))
                    .padding(2)
            case .need:
                Circle()
                    .fill(OpenClawActivityPalette.amber)
                    .frame(width: 10, height: 10)
            case .finished:
                Image(systemName: "checkmark")
                    .font(OpenClawActivityType.symbol(size: 12, weight: .bold))
                    .foregroundStyle(OpenClawActivityPalette.green)
            case .failed:
                Image(systemName: "exclamationmark")
                    .font(OpenClawActivityType.symbol(size: 14, weight: .bold))
                    .foregroundStyle(OpenClawActivityPalette.red)
            case .offline:
                Image(systemName: "wifi.slash")
                    .font(OpenClawActivityType.symbol(size: 12, weight: .semibold))
                    .foregroundStyle(OpenClawActivityPalette.ink3)
            case .wave:
                OpenClawActivityWave(samples: self.samples)
            case .muted:
                OpenClawActivityWave(samples: [], muted: true)
            }
        }
        .frame(width: OpenClawActivityMetrics.indicator, height: OpenClawActivityMetrics.indicator)
        .accessibilityHidden(true)
    }
}

/// The status mark on the right of the compact island, in a 24 pt square.
struct OpenClawActivityMarkView: View {
    var mark: OpenClawActivityPresentation.Mark
    var samples: [Double] = []
    var wave = 0
    var animates = false

    var body: some View {
        Group {
            switch self.mark {
            case .dots:
                OpenClawActivityDots(wave: self.wave, animates: self.animates)
            case .need:
                Circle()
                    .fill(OpenClawActivityPalette.amber)
                    .frame(width: 10, height: 10)
            case .finished:
                Image(systemName: "checkmark")
                    .font(OpenClawActivityType.symbol(size: 13, weight: .bold))
                    .foregroundStyle(OpenClawActivityPalette.green)
            case .failed:
                Image(systemName: "exclamationmark")
                    .font(OpenClawActivityType.symbol(size: 15, weight: .bold))
                    .foregroundStyle(OpenClawActivityPalette.red)
            case .offline:
                Image(systemName: "wifi.slash")
                    .font(OpenClawActivityType.symbol(size: 13, weight: .semibold))
                    .foregroundStyle(OpenClawActivityPalette.ink3)
            case .wave:
                OpenClawActivityWave(samples: self.samples)
            case .muted:
                OpenClawActivityWave(samples: [], muted: true)
            }
        }
        .frame(width: OpenClawActivityMetrics.compactMark, height: OpenClawActivityMetrics.compactMark)
    }
}

/// Fades the last 24 pt of a line that does not fit, instead of an ellipsis.
private struct OpenClawActivityEdgeFade: ViewModifier {
    func body(content: Content) -> some View {
        content
            .lineLimit(1)
            .fixedSize(horizontal: true, vertical: false)
            .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
            .clipped()
            .mask {
                GeometryReader { proxy in
                    LinearGradient(
                        stops: [
                            .init(color: .black, location: 0),
                            .init(color: .black, location: max(0, 1 - 24 / max(proxy.size.width, 1))),
                            .init(color: .clear, location: 1),
                        ],
                        startPoint: .leading,
                        endPoint: .trailing)
                }
            }
    }
}

extension View {
    fileprivate func activityEdgeFade() -> some View {
        self.modifier(OpenClawActivityEdgeFade())
    }
}

// MARK: - Body

/// Which surface draws the content. The Lock Screen gives the indicator column more room.
enum OpenClawActivitySurface {
    case island
    case lockScreen

    var indicatorColumn: CGFloat {
        self == .lockScreen ? 28 : OpenClawActivityMetrics.indicator
    }

    var indicatorGap: CGFloat {
        self == .lockScreen ? 10 : 8
    }
}

struct OpenClawActivityLinesView: View {
    var lines: [OpenClawActivityPresentation.Line]
    var surface: OpenClawActivitySurface
    var stepID: Int
    var samples: [Double] = []
    var spins = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(self.lines) { line in
                if line.style == .question {
                    OpenClawActivityMessageView(text: line.text, surface: self.surface, indicator: line.indicator)
                } else {
                    self.singleLine(line)
                }
            }
        }
        .id(self.stepID)
        .transition(.push(from: .bottom))
    }

    private func singleLine(_ line: OpenClawActivityPresentation.Line) -> some View {
        HStack(spacing: self.surface.indicatorGap) {
            OpenClawActivityIndicatorView(indicator: line.indicator, samples: self.samples, spins: self.spins)
                .frame(width: self.surface.indicatorColumn)
            Text(verbatim: line.text)
                .font(line.style == .command ? OpenClawActivityType.command : OpenClawActivityType.line)
                .foregroundStyle(line.style == .secondary ? OpenClawActivityPalette
                    .ink2 : OpenClawActivityPalette.ink)
                .activityEdgeFade()
        }
        .frame(height: OpenClawActivityMetrics.lineHeight)
        .opacity(line.style == .context ? 0.4 : 1)
    }
}

struct OpenClawActivityMessageView: View {
    var text: String
    var surface: OpenClawActivitySurface
    var indicator: OpenClawActivityPresentation.Indicator

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: self.surface.indicatorGap) {
            OpenClawActivityIndicatorView(indicator: self.indicator)
                .frame(width: self.surface.indicatorColumn)
                .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 5 }
            Text(verbatim: self.text)
                .font(self.indicator == .need ? OpenClawActivityType.line : OpenClawActivityType.reply)
                .foregroundStyle(OpenClawActivityPalette.ink.opacity(self.indicator == .need ? 1 : 0.9))
                .lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

/// A button as the activity draws it. The widget wraps it in an intent or a link; the Settings
/// preview shows it as is.
struct OpenClawActivityButtonLabel: View {
    var title: String
    var primary: Bool

    var body: some View {
        Text(verbatim: self.title)
            .font(OpenClawActivityType.button)
            .foregroundStyle(self.primary ? Color.black : OpenClawActivityPalette.ink)
            .lineLimit(1)
            .frame(maxWidth: .infinity)
            .frame(height: OpenClawActivityMetrics.buttonHeight)
            .background(
                self.primary ? Color.white : OpenClawActivityPalette.fill,
                in: Capsule())
            .contentShape(Capsule())
    }
}

struct OpenClawActivityRoundButtonLabel: View {
    enum Kind {
        case mute(on: Bool)
        case endCall
    }

    var kind: Kind
    var size: CGFloat = OpenClawActivityMetrics.callButton

    private var style: (symbol: String, foreground: Color, background: Color) {
        switch self.kind {
        case let .mute(on):
            on ? ("mic.slash.fill", .black, .white) : (
                "mic.fill",
                OpenClawActivityPalette.ink,
                OpenClawActivityPalette.fill)
        case .endCall:
            ("phone.down.fill", OpenClawActivityPalette.ink, OpenClawActivityPalette.red)
        }
    }

    var body: some View {
        Image(systemName: self.style.symbol)
            .font(OpenClawActivityType.symbol(size: 17, weight: .semibold))
            .foregroundStyle(self.style.foreground)
            .frame(width: self.size, height: self.size)
            .background(self.style.background, in: Circle())
            .contentShape(Circle())
    }
}

struct OpenClawActivityStopLabel: View {
    var body: some View {
        HStack(spacing: 7) {
            Image(systemName: "stop.fill")
                .font(OpenClawActivityType.symbol(size: 11, weight: .semibold))
            Text("Stop")
                .font(OpenClawActivityType.button)
        }
        .foregroundStyle(OpenClawActivityPalette.ink)
        .padding(.leading, 16)
        .padding(.trailing, 18)
        .frame(height: OpenClawActivityMetrics.buttonHeight)
        .background(OpenClawActivityPalette.fill, in: Capsule())
        .contentShape(Capsule())
    }
}

/// How the body asks for its buttons. The widget supplies intents and links; the preview supplies
/// plain labels, so both share one layout.
struct OpenClawActivityControls<ActionButton: View, MuteButton: View, EndButton: View, StopButton: View> {
    var action: (OpenClawActivityPresentation.Action) -> ActionButton
    var mute: (Bool, CGFloat) -> MuteButton
    var endCall: (CGFloat) -> EndButton
    var stop: () -> StopButton
}

extension OpenClawActivityPresentation.Action {
    var title: String {
        switch self {
        case .deny: String(localized: "Deny")
        case .allowOnce: String(localized: "Allow once")
        case .review: String(localized: "Review")
        case .answer: String(localized: "Answer")
        case let .option(_, label): label
        }
    }

    /// Deny and the question's choices are gray; the answer that moves on is white.
    var isPrimary: Bool {
        switch self {
        case .deny, .option: false
        case .allowOnce, .review, .answer: true
        }
    }
}

/// Everything below the caption: the line or lines, the reply, then the buttons.
struct OpenClawActivityContentView<A: View, M: View, E: View, S: View>: View {
    var presentation: OpenClawActivityPresentation
    var surface: OpenClawActivitySurface
    var samples: [Double]
    var controls: OpenClawActivityControls<A, M, E, S>
    var spins = false

    private var lines: [OpenClawActivityPresentation.Line] {
        self.surface == .lockScreen ? self.presentation.lockLines : self.presentation.islandLines
    }

    var body: some View {
        if let call = self.presentation.call {
            if call.showsStop {
                VStack(alignment: .leading, spacing: 12) {
                    self.linesView
                    HStack(spacing: 8) {
                        self.controls.stop()
                        Spacer(minLength: 8)
                        self.controls.mute(call.isMuted, OpenClawActivityMetrics.buttonHeight)
                        self.controls.endCall(OpenClawActivityMetrics.buttonHeight)
                    }
                }
            } else {
                HStack(spacing: 12) {
                    self.linesView
                    HStack(spacing: 8) {
                        self.controls.mute(call.isMuted, OpenClawActivityMetrics.callButton)
                        self.controls.endCall(OpenClawActivityMetrics.callButton)
                    }
                }
            }
        } else {
            VStack(alignment: .leading, spacing: 12) {
                if let reply = self.presentation.reply {
                    OpenClawActivityMessageView(text: reply, surface: self.surface, indicator: .finished)
                } else {
                    self.linesView
                }
                if !self.presentation.actions.isEmpty {
                    HStack(spacing: 8) {
                        ForEach(self.presentation.actions, id: \.self) { action in
                            self.controls.action(action)
                        }
                    }
                }
            }
        }
    }

    private var linesView: some View {
        OpenClawActivityLinesView(
            lines: self.lines,
            surface: self.surface,
            stepID: self.presentation.stepID,
            samples: self.samples,
            spins: self.spins)
    }
}

struct OpenClawActivityCaption: View {
    var text: String

    var body: some View {
        Text(verbatim: self.text)
            .font(OpenClawActivityType.caption)
            .foregroundStyle(OpenClawActivityPalette.ink2)
            .activityEdgeFade()
    }
}

/// The Lock Screen and StandBy card.
struct OpenClawActivityLockScreenView<A: View, M: View, E: View, S: View>: View {
    var presentation: OpenClawActivityPresentation
    var avatar: UIImage?
    var badge: String
    var samples: [Double]
    var controls: OpenClawActivityControls<A, M, E, S>
    var spins = false

    var body: some View {
        VStack(
            alignment: .leading,
            spacing: self.presentation.call != nil && self.presentation.call?.showsStop == false ? 4 : 8)
        {
            HStack(spacing: 10) {
                OpenClawActivityAvatar(
                    image: self.avatar,
                    badge: self.badge,
                    size: OpenClawActivityMetrics.expandedAvatar,
                    dims: self.presentation.dimsAvatar,
                    cutout: Color(red: 30 / 255, green: 30 / 255, blue: 33 / 255))
                OpenClawActivityCaption(text: self.presentation.caption)
            }
            .frame(height: 28)
            OpenClawActivityContentView(
                presentation: self.presentation,
                surface: .lockScreen,
                samples: self.samples,
                controls: self.controls,
                spins: self.spins)
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 16)
    }
}

/// The expanded island's body, below the band that holds the avatar.
struct OpenClawActivityExpandedBodyView<A: View, M: View, E: View, S: View>: View {
    var presentation: OpenClawActivityPresentation
    var samples: [Double]
    var controls: OpenClawActivityControls<A, M, E, S>
    var spins = false

    var body: some View {
        if let call = self.presentation.call, !call.showsStop {
            // In a call, Mute and End call sit beside the caption and the line together.
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    OpenClawActivityCaption(text: self.presentation.caption)
                    OpenClawActivityLinesView(
                        lines: self.presentation.islandLines,
                        surface: .island,
                        stepID: self.presentation.stepID,
                        samples: self.samples,
                        spins: self.spins)
                }
                HStack(spacing: 8) {
                    self.controls.mute(call.isMuted, OpenClawActivityMetrics.callButton)
                    self.controls.endCall(OpenClawActivityMetrics.callButton)
                }
            }
        } else {
            VStack(alignment: .leading, spacing: 4) {
                OpenClawActivityCaption(text: self.presentation.caption)
                OpenClawActivityContentView(
                    presentation: self.presentation,
                    surface: .island,
                    samples: self.samples,
                    controls: self.controls,
                    spins: self.spins)
            }
        }
    }
}
