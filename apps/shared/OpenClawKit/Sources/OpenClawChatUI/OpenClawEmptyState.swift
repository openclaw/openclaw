#if os(iOS)
import OpenClawKit
import SwiftUI

/// The fonts of an empty state. The app passes its own type scale; an empty chat uses the chat's.
public struct OpenClawEmptyStateTypography {
    public var title: Font
    public var message: Font
    public var action: Font

    public init(title: Font, message: Font, action: Font) {
        self.title = title
        self.message = message
        self.action = action
    }

    static var chat: Self {
        Self(
            title: OpenClawChatTypography.display(size: 22, weight: .semibold, relativeTo: .title2),
            message: OpenClawChatTypography.body(size: 16, weight: .regular, relativeTo: .callout),
            action: OpenClawChatTypography.display(size: 15, weight: .semibold, relativeTo: .subheadline))
    }
}

/// The one look for a page or an empty chat that can't show its content: the system's empty state with an SF Symbol,
/// a title that names the cause, an optional line of help and the actions under them.
///
/// `ContentUnavailableView` owns the layout and Dynamic Type; this sets the colors and one rhythm for the actions:
/// the same gap below the text whether or not there is a line of help.
public struct OpenClawEmptyState<Actions: View>: View {
    /// `ContentUnavailableView` sets its actions about 30 pt under a line of help but only 10 under a bare title.
    /// These even both out to one gap, a little tighter than the system's, so the text and its actions read as one
    /// group. They stay fixed: the system's own gap already grows with Dynamic Type.
    private static var underTitle: CGFloat {
        14
    }

    private static var underHelp: CGFloat {
        -6
    }

    private let systemImage: String
    private let title: String
    private let message: String?
    private let isWorking: Bool
    private let typography: OpenClawEmptyStateTypography
    private let actionsInset: CGFloat
    private let actions: Actions
    /// Red Hat Display's line height sets the title lower under the symbol than the system font would.
    @ScaledMetric(relativeTo: .title2) private var titleLift: CGFloat = 4

    /// - Parameters:
    ///   - isWorking: Waiting on the Gateway: a spinner takes the symbol's place and the title turns quiet without
    ///     changing size.
    ///   - actionsInset: How far the first action's visible top sits inside its tap area, so the gap is measured to
    ///     what the person sees.
    public init(
        systemImage: String,
        title: String,
        message: String? = nil,
        isWorking: Bool = false,
        typography: OpenClawEmptyStateTypography,
        actionsInset: CGFloat = 0,
        @ViewBuilder actions: () -> Actions)
    {
        self.systemImage = systemImage
        self.title = title
        self.message = message
        self.isWorking = isWorking
        self.typography = typography
        self.actionsInset = actionsInset
        self.actions = actions()
    }

    public var body: some View {
        ContentUnavailableView {
            Label {
                Text(verbatim: self.title)
                    .font(self.typography.title)
                    .foregroundStyle(self.isWorking ? Self.secondaryText : Color(uiColor: OpenClawIOSBrand.strongText))
                    .padding(.top, -self.titleLift)
                    .accessibilityAddTraits(.isHeader)
            } icon: {
                if self.isWorking {
                    ProgressView()
                        .controlSize(.large)
                        .tint(Self.secondaryText)
                } else {
                    Image(systemName: self.systemImage)
                        .symbolVariant(.fill)
                        .foregroundStyle(Color(uiColor: OpenClawIOSBrand.tertiaryText))
                }
            }
        } description: {
            if let message {
                Text(verbatim: message)
                    .font(self.typography.message)
                    .foregroundStyle(Self.secondaryText)
            }
        } actions: {
            Group {
                self.actions
            }
            .padding(.top, (self.message == nil ? Self.underTitle : Self.underHelp) - self.actionsInset)
        }
    }

    private static var secondaryText: Color {
        Color(uiColor: OpenClawIOSBrand.secondaryText)
    }
}

/// The title inside an empty state's capsule, with the room the capsule keeps around it.
public struct OpenClawEmptyStateActionTitle: View {
    private let title: String
    private let typography: OpenClawEmptyStateTypography

    public init(_ title: String, typography: OpenClawEmptyStateTypography) {
        self.title = title
        self.typography = typography
    }

    public var body: some View {
        Text(verbatim: self.title)
            .font(self.typography.action)
            .padding(.horizontal, 4)
    }
}

extension View {
    /// An empty state's main action: a bordered capsule in the text color.
    public func openClawEmptyStateCapsule() -> some View {
        self
            .buttonStyle(.bordered)
            .buttonBorderShape(.capsule)
            .tint(Color(uiColor: OpenClawIOSBrand.text))
    }
}
#endif
