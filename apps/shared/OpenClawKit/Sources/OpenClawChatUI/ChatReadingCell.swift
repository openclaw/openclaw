#if os(iOS)
import OpenClawKit
import SwiftUI

extension View {
    public func chatSectionSurface(_ fill: Color = Color(uiColor: .secondarySystemGroupedBackground)) -> some View {
        self.background(fill, in: .rect(cornerRadius: 26)).clipShape(.rect(cornerRadius: 26))
    }

    func chatReadingText() -> some View {
        self.font(OpenClawChatTypography.settingsBody)
            .foregroundStyle(Color(uiColor: OpenClawIOSBrand.strongText))
            .frame(maxWidth: .infinity, minHeight: 22, alignment: .leading)
            .padding(.horizontal, 18)
            .padding(.vertical, 15)
    }
}

public struct ChatSection<Trailing: View, Content: View>: View {
    let title: LocalizedStringKey
    let trailing: Trailing
    let content: Content

    public init(
        _ title: LocalizedStringKey,
        @ViewBuilder trailing: () -> Trailing,
        @ViewBuilder content: () -> Content)
    {
        self.title = title
        self.trailing = trailing()
        self.content = content()
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(self.title)
                .font(OpenClawChatTypography.settingsSubhead)
                .foregroundStyle(Color(uiColor: OpenClawIOSBrand.tertiaryText))
                .accessibilityAddTraits(.isHeader)
                .frame(maxWidth: .infinity, alignment: .leading)
                .overlay(alignment: Alignment(horizontal: .trailing, vertical: .firstTextBaseline)) { self.trailing }
                .padding(.horizontal, 4)
            self.content
        }
    }
}

extension ChatSection where Trailing == EmptyView {
    public init(_ title: LocalizedStringKey, @ViewBuilder content: () -> Content) {
        self.init(title, trailing: { EmptyView() }, content: content)
    }
}
#endif
