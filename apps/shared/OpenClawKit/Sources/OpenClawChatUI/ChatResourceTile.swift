#if os(iOS)
import OpenClawKit
import SwiftUI

public struct ChatResourceTile<Lead: View, Detail: View, Trailing: View>: View {
    @ScaledMetric(relativeTo: .footnote) private var leadSide: CGFloat = 36
    let name: String
    let official: Bool
    let nameLineLimit: Int
    let lead: Lead
    let detail: Detail
    let trailing: Trailing

    public init(
        name: String,
        nameLineLimit: Int = 1,
        official: Bool = false,
        @ViewBuilder lead: () -> Lead,
        @ViewBuilder detail: () -> Detail,
        @ViewBuilder trailing: () -> Trailing = { EmptyView() })
    {
        self.official = official
        self.name = name
        self.nameLineLimit = nameLineLimit
        self.lead = lead()
        self.detail = detail()
        self.trailing = trailing()
    }

    public var body: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        HStack(spacing: 10) {
            self.lead
                .foregroundStyle(Color(uiColor: OpenClawIOSBrand.secondaryText))
                .frame(width: self.leadSide, height: self.leadSide)
                .background(
                    OpenClawChatTheme.assistantText.opacity(0.07),
                    in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 4) {
                    Text(verbatim: self.name).lineLimit(self.nameLineLimit)
                    if self.official {
                        Image(systemName: "checkmark.seal.fill")
                            .foregroundStyle(OpenClawChatTheme.accent)
                            .accessibilityLabel("Official")
                    }
                }
                .font(OpenClawChatTypography.body(size: 13, weight: .medium, relativeTo: .footnote))
                .foregroundStyle(OpenClawChatTheme.assistantText)
                self.detail
                    .font(OpenClawChatTypography.caption)
                    .foregroundStyle(Color(uiColor: OpenClawIOSBrand.tertiaryText))
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            self.trailing
                .foregroundStyle(Color(uiColor: OpenClawIOSBrand.tertiaryText))
        }
        .padding(.vertical, 9)
        .padding(.leading, 9)
        .padding(.trailing, 12)
        .background(Color(uiColor: OpenClawIOSBrand.raisedSurface), in: shape)
        .overlay(shape.strokeBorder(Color(uiColor: OpenClawIOSBrand.border), lineWidth: 1))
        .contentShape(shape)
    }
}
#endif
