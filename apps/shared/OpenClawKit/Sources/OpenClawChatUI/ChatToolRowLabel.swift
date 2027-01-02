import SwiftUI

/// The working claw keeps its own height; only its horizontal slot is shared with tool rows.
struct ChatTranscriptIconColumn: DynamicProperty {
    #if os(iOS)
    @ScaledMetric(relativeTo: .body) var width: CGFloat = 16
    let spacing: CGFloat = 8
    #else
    let width: CGFloat? = nil
    let spacing: CGFloat = 9
    #endif
}

#if os(iOS)

extension View {
    func chatActionRow() -> some View {
        self.frame(maxWidth: .infinity, minHeight: 36, alignment: .leading)
    }
}

enum ChatToolRowIcon {
    case asset(String)
    case sfSymbol(String)
    case avatar(String)
}

/// Align every transcript tool to the first line, even when the title needs two lines.
struct ChatToolRowLabel<Label: View>: View {
    let icon: ChatToolRowIcon?
    let iconTint: Color?
    let disclosure: Angle?
    let detail: String?
    let marksFailure: Bool
    @ViewBuilder let label: Label
    @Environment(\.layoutDirection) private var layoutDirection
    private var iconColumn = ChatTranscriptIconColumn()
    @ScaledMetric(relativeTo: .body) private var bodySize = OpenClawChatTypography.transcriptBodySize

    init(
        asset: String? = nil,
        symbol: String? = nil,
        iconTint: Color? = nil,
        disclosure: Angle? = nil,
        @ViewBuilder label: () -> Label)
    {
        self.init(
            icon: symbol.map(ChatToolRowIcon.sfSymbol) ?? asset.map(ChatToolRowIcon.asset),
            iconTint: iconTint,
            disclosure: disclosure,
            label: label)
    }

    init(
        icon: ChatToolRowIcon?,
        iconTint: Color? = nil,
        disclosure: Angle? = nil,
        detail: String? = nil,
        marksFailure: Bool = false,
        @ViewBuilder label: () -> Label)
    {
        self.icon = icon
        self.iconTint = iconTint
        self.disclosure = disclosure
        self.detail = detail
        self.marksFailure = marksFailure
        self.label = label()
    }

    @ViewBuilder
    private func glyph(_ icon: ChatToolRowIcon) -> some View {
        switch icon {
        case let .avatar(key):
            OpenClawSubagentAvatar(key: key, size: self.iconColumn.width)
        case let .asset(name):
            Image(decorative: name, bundle: .module).renderingMode(.template).resizable().scaledToFit()
        case let .sfSymbol(name):
            Image(systemName: name).renderingMode(.template).resizable().scaledToFit()
        }
    }

    var body: some View {
        let halfCap = OpenClawChatTypography.bodyUIFont.withSize(self.bodySize).capHeight / 2
        HStack(alignment: .firstTextBaseline, spacing: self.iconColumn.spacing) {
            if let icon {
                self.glyph(icon)
                    .foregroundStyle(self.iconTint ?? Color(uiColor: .secondaryLabel))
                    .frame(width: self.iconColumn.width, height: self.iconColumn.width)
                    .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + halfCap }
                    .accessibilityHidden(true)
            }
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                self.label
                    .fixedSize(horizontal: false, vertical: true)
                if let disclosure {
                    Image(systemName: "chevron.forward")
                        .font(.system(size: self.bodySize * 0.6, weight: .semibold))
                        .rotationEffect(self
                            .layoutDirection == .rightToLeft ? .degrees(-disclosure.degrees) : disclosure)
                        .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + halfCap }
                        .accessibilityHidden(true)
                }
                if let detail {
                    HStack(alignment: .firstTextBaseline, spacing: 3) {
                        if self.marksFailure {
                            Image(systemName: "exclamationmark.circle")
                                .font(.system(size: self.bodySize * 0.8))
                                .accessibilityHidden(true)
                        }
                        Text(verbatim: detail)
                    }
                    .fixedSize(horizontal: false, vertical: true)
                    .layoutPriority(1)
                }
            }
            .font(OpenClawChatTypography.transcriptWork)
        }
        .foregroundStyle(Color(uiColor: .secondaryLabel))
    }
}
#endif
