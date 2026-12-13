import OpenClawChatUI
import OpenClawKit
import SwiftUI

/// Who else has this chat open (ui/src/pages/chat/chat-mobile-people-grid.tsx): up to two faces,
/// then how many more people, you included.
struct ChatPeoplePill: View {
    let viewers: [OpenClawChatSessionViewer]
    @Environment(\.colorScheme) private var colorScheme
    private static let face: CGFloat = 24
    /// The "+N" disc: its own neutral in each theme, so it never matches the capsule.
    private static let lightMoreFill = Color(red: 213 / 255.0, green: 210 / 255.0, blue: 205 / 255.0)
    private static let lightMoreInk = Color(red: 28 / 255.0, green: 28 / 255.0, blue: 27 / 255.0)
    private static let darkMoreFill = Color(red: 106 / 255.0, green: 105 / 255.0, blue: 100 / 255.0)
    private static let darkMoreInk = Color.white

    var body: some View {
        let shown = Array(self.viewers.prefix(2))
        let total = self.viewers.count + 1
        let more = total - shown.count
        HStack(spacing: -6) {
            ForEach(shown) { viewer in
                OpenClawChatPersonInitials(
                    name: viewer.name,
                    hue: OpenClawChatParticipantColors.hue(for: viewer.profileID ?? viewer.id),
                    size: Self.face)
                    .overlay(Circle().strokeBorder(self.ring, lineWidth: 1.5))
            }
            if more > 0 {
                Text(verbatim: Self.moreLabel(more))
                    .font(OpenClawChatTypography.avatarMark(diameter: Self.face, fraction: 10 / 24))
                    .monospacedDigit()
                    .foregroundStyle(self.colorScheme == .dark ? Self.darkMoreInk : Self.lightMoreInk)
                    .frame(width: Self.face, height: Self.face)
                    .background(Circle().fill(self.colorScheme == .dark ? Self.darkMoreFill : Self.lightMoreFill))
                    .overlay(Circle().strokeBorder(self.ring, lineWidth: 1.5))
            }
        }
        .padding(.horizontal, 10)
        .frame(height: OpenClawProMetric.compactControlSize)
        .openClawToolbarHitTarget(preservesIntrinsicWidth: true)
        .glassEffect(.regular, in: .capsule)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: String(format: String(localized: "%lld people viewing"), total)))
        .accessibilityIdentifier("chat-people-pill")
    }

    /// "+N" up to nine more people; "9+" past that.
    private static func moreLabel(_ more: Int) -> String {
        more > 9 ? "9+" : "+" + String(more)
    }

    private var ring: Color {
        Color(uiColor: OpenClawIOSBrand.canvas)
    }
}
