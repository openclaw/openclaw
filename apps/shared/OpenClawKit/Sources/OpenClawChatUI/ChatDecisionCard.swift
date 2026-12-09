#if os(iOS)
import OpenClawKit
import SwiftUI

/// A decision that waits in the chat: a question, an approval or a plan. The title says what is being decided;
/// the content holds the choices or the request; the footer holds at most one quiet action and one filled one.
public struct OpenClawDecisionCard<Trailing: View, Content: View, Footer: View>: View {
    private let title: Text
    private let error: String?
    private let trailing: Trailing
    private let content: Content
    private let footer: Footer

    public init(
        _ title: Text,
        error: String? = nil,
        @ViewBuilder trailing: () -> Trailing,
        @ViewBuilder content: () -> Content,
        @ViewBuilder footer: () -> Footer)
    {
        self.title = title
        self.error = error
        self.trailing = trailing()
        self.content = content()
        self.footer = footer()
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                self.title
                    .font(OpenClawChatTypography.headline)
                    .foregroundStyle(Color(uiColor: OpenClawIOSBrand.strongText))
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityAddTraits(.isHeader)
                self.trailing
                    .font(OpenClawChatTypography.body(size: 13, weight: .regular, relativeTo: .footnote))
                    .monospacedDigit()
                    .foregroundStyle(Color(uiColor: OpenClawIOSBrand.tertiaryText))
            }
            .padding(.horizontal, 2)
            .padding(.top, 2)
            .padding(.bottom, 10)
            self.content
            if let error {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Image(systemName: "exclamationmark.circle")
                        .font(.system(size: 12, weight: .medium))
                        .accessibilityHidden(true)
                    Text(verbatim: error)
                        .font(OpenClawChatTypography.body(size: 13, weight: .regular, relativeTo: .footnote))
                        .fixedSize(horizontal: false, vertical: true)
                }
                .foregroundStyle(Color(uiColor: OpenClawIOSBrand.danger))
                .padding(.horizontal, 2)
                .padding(.top, 10)
            }
            HStack(spacing: 6) { self.footer }
                .frame(maxWidth: .infinity, alignment: .trailing)
                .padding(.top, 12)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            Color(uiColor: OpenClawIOSBrand.raisedSurface),
            in: RoundedRectangle(cornerRadius: OpenClawDecisionCardMetrics.cornerRadius, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: OpenClawDecisionCardMetrics.cornerRadius, style: .continuous)
                .strokeBorder(Color(uiColor: OpenClawIOSBrand.border), lineWidth: 1)
                .allowsHitTesting(false)
        }
    }
}

public enum OpenClawDecisionCardMetrics {
    /// The card's corner. The cell inside it keeps 10, so the corners stay concentric over the 12 pt margin.
    public static let cornerRadius: CGFloat = 22
    public static let wellRadius: CGFloat = 10
    public static let rowHeight: CGFloat = 44
}

extension View {
    /// The card's inner cell: the choices, the command or the request.
    public func openClawDecisionWell() -> some View {
        self.background(
            Color(uiColor: OpenClawIOSBrand.mutedSurface),
            in: RoundedRectangle(cornerRadius: OpenClawDecisionCardMetrics.wellRadius, style: .continuous))
            .clipShape(RoundedRectangle(cornerRadius: OpenClawDecisionCardMetrics.wellRadius, style: .continuous))
    }
}

/// The footer's two buttons: the quiet one is text only, the filled one is ink, both 44 pt tall.
public struct OpenClawDecisionButtonStyle: ButtonStyle {
    private let isProminent: Bool
    @Environment(\.isEnabled) private var isEnabled

    public static var quiet: Self {
        Self(isProminent: false)
    }

    public static var prominent: Self {
        Self(isProminent: true)
    }

    private init(isProminent: Bool) {
        self.isProminent = isProminent
    }

    public func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(OpenClawChatTypography.body(size: 17, weight: .medium, relativeTo: .body))
            .lineLimit(1)
            .padding(.horizontal, self.isProminent ? 18 : 12)
            .frame(minHeight: OpenClawDecisionCardMetrics.rowHeight)
            .foregroundStyle(Color(uiColor: self.isProminent ? OpenClawIOSBrand.prominentForeground : OpenClawIOSBrand
                    .strongText))
            .background {
                if self.isProminent {
                    Capsule().fill(Color(uiColor: OpenClawIOSBrand.prominentFill))
                }
            }
            .contentShape(Capsule())
            .opacity(self.isEnabled ? (configuration.isPressed ? 0.7 : 1) : 0.38)
    }
}
#endif
