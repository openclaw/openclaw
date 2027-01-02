#if os(iOS)
import OpenClawKit
import SwiftUI

public struct OpenClawChatAppearanceSample: View {
    private let typography: OpenClawThemeTypography
    private let text: Color
    private let bubble: Color

    public init(typography: OpenClawThemeTypography, text: Color, bubble: Color) {
        self.typography = typography
        self.text = text
        self.bubble = bubble
    }

    public var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                self.question("Plan a quiet weekend in Lisbon")
                VStack(alignment: .leading, spacing: 7) {
                    self.prose("Here’s a light plan for Saturday:")
                    self.item("**Morning:** coffee at the market, then the river walk")
                    self.item("**Lunch:** the small place on Rua das Flores, booked for 13:00")
                    self.item("**Afternoon:** the tile museum, open until 18:00")
                }
                self.question("What about Sunday?")
                self.prose("Take the early train to Sintra and start at the palace.")
            }
            .foregroundStyle(self.text)
            .lineSpacing(3)
            .frame(maxWidth: .infinity, alignment: .leading)
            .chatColumn(margin: 16)
            .padding(.vertical, 24)
        }
        .scrollBounceBehavior(.basedOnSize)
    }

    private func prose(_ text: LocalizedStringKey) -> some View {
        Text(text)
            .font(OpenClawChatTypography.themed(
                self.typography.chatBody, size: OpenClawChatTypography.bodySize, weight: .regular, relativeTo: .body))
            .fixedSize(horizontal: false, vertical: true)
    }

    private func question(_ text: LocalizedStringKey) -> some View {
        self.prose(text)
            .padding(.horizontal, 15)
            .padding(.vertical, 9)
            .background(self.bubble, in: .rect(cornerRadius: 20))
            .frame(maxWidth: .infinity, alignment: .trailing)
    }

    private func item(_ text: LocalizedStringKey) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            self.prose("•").opacity(0.55).accessibilityHidden(true)
            self.prose(text)
        }
        .padding(.leading, 6)
    }
}
#endif
