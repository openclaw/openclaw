#if os(iOS)
import SwiftUI

/// Who else is typing, in one line above the composer: their initials, three dots and their names.
/// Never what they type.
struct ChatTypingRow: View {
    let viewModel: OpenClawChatViewModel
    private static let face: CGFloat = 16

    var body: some View {
        let typists = self.viewModel.sessionTypists
        if !typists.isEmpty {
            let label = Self.label(typists.map(\.name))
            HStack(spacing: 6) {
                HStack(spacing: -3) {
                    ForEach(typists.prefix(2)) { typist in
                        Text(verbatim: typist.name.first.map { String($0).uppercased() } ?? "?")
                            .font(OpenClawChatTypography.avatarMark(diameter: Self.face, fraction: 0.5))
                            .foregroundStyle(.white)
                            .frame(width: Self.face, height: Self.face)
                            .background(Circle().fill(OpenClawChatTheme.muted))
                    }
                }
                ChatTypingDots()
                Text(verbatim: label)
                    .font(OpenClawChatTypography.footnote)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 6)
            .padding(.top, 6)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text(verbatim: label))
            .accessibilityIdentifier("chat-typing-row")
        }
    }

    /// Two names at most; three or more people read as several (web `chat-typing-indicator.tsx`).
    static func label(_ names: [String]) -> String {
        switch names.count {
        case 1: String(format: String(localized: "%@ is typing…"), names[0])
        case 2: String(format: String(localized: "%@ and %@ are typing…"), names[0], names[1])
        default: String(localized: "Several people are typing…")
        }
    }
}

/// Three dots in a quiet capsule; they pulse in turn unless Reduce Motion is on.
private struct ChatTypingDots: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        TimelineView(.animation(minimumInterval: 1 / 15, paused: self.reduceMotion)) { context in
            let phase = context.date.timeIntervalSinceReferenceDate
            HStack(spacing: 3) {
                ForEach(0..<3, id: \.self) { index in
                    Circle()
                        .fill(Color.secondary)
                        .frame(width: 4, height: 4)
                        .opacity(self.reduceMotion ? 0.7 : 0.35 + 0.65 * Self.pulse(phase - Double(index) * 0.2))
                }
            }
            .padding(.horizontal, 7)
            .frame(height: 16)
            .background(Capsule().fill(Color.secondary.opacity(0.14)))
        }
    }

    private static func pulse(_ time: Double) -> Double {
        let cycle = time.truncatingRemainder(dividingBy: 1.2) / 1.2
        return max(0, sin(cycle * .pi * 2))
    }
}
#endif
