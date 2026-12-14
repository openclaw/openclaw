import OpenClawKit
import SwiftUI

struct ChatAssistantIntroCard: View {
    let text: String
    let prompts: [OpenClawChatView.StarterPrompt]
    let onPrompt: (OpenClawChatView.StarterPrompt) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(self.text)
                .font(OpenClawChatTypography.body)
                .foregroundStyle(OpenClawChatTheme.assistantText)
                .multilineTextAlignment(.leading)
                .padding(.vertical, 10)
                .padding(.horizontal, 14)
                .background(
                    RoundedRectangle(cornerRadius: 18, style: .continuous)
                        .fill(OpenClawChatTheme.assistantBubble))

            ForEach(self.prompts) { prompt in
                Button {
                    self.onPrompt(prompt)
                } label: {
                    HStack(spacing: 8) {
                        Text(prompt.title)
                            .font(OpenClawChatTypography.body(size: 15, weight: .semibold, relativeTo: .callout))
                            .multilineTextAlignment(.leading)
                        Spacer(minLength: 8)
                        Image(systemName: "arrow.up.right")
                            .font(OpenClawChatTypography.captionSemiBold)
                            .foregroundStyle(.secondary)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .background(
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .fill(OpenClawChatTheme.subtleCard))
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("chat-starter-\(prompt.id)")
            }
        }
        .frame(maxWidth: 340, alignment: .leading)
        .padding(.top, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

#if os(macOS)
/// macOS chat windows: opening a chat shows nothing at first, because most loads finish within the
/// delay; a slower load then shows a plain centered spinner. iOS draws `ChatTranscriptSkeleton`.
struct ChatDelayedLoadingIndicator: View {
    static let delay: Duration = .milliseconds(1500)
    @State private var isVisible = false

    var body: some View {
        ZStack {
            if self.isVisible {
                // Neutral ink: the app tint is the accent red, reserved for the primary action.
                ProgressView()
                    .tint(.secondary)
                    .transition(.opacity)
            }
        }
        .task {
            do {
                try await Task.sleep(for: Self.delay)
            } catch {
                return
            }
            withAnimation(.easeIn(duration: 0.2)) { self.isVisible = true }
        }
    }
}
#endif

/// An empty chat's notice. On iPhone it reads like the app's other empty pages (`OpenClawUnavailableView`): the
/// same type, colors and filled symbol, the same capsule action and one gap between the text and that action,
/// whether or not there is a line of help.
struct ChatNoticeCard: View {
    let systemImage: String
    let title: String
    let message: String?
    let actionTitle: String?
    let action: (() -> Void)?

    #if os(iOS)
    /// `ContentUnavailableView` sets its actions about 30 pt under a line of help but only 10 under a bare title;
    /// the app evens both out to one gap.
    private static let underTitle: CGFloat = 14
    private static let underHelp: CGFloat = -6
    /// The capsule keeps the app's size, and its touch area reaches this far around it, at least as large as the
    /// large button it replaced.
    private static let touchOutset: CGFloat = 10
    private static let touchSideOutset: CGFloat = 8
    /// Red Hat Display's line height sets the title lower under the symbol than the system font would.
    @ScaledMetric(relativeTo: .title2) private var titleLift: CGFloat = 4
    #endif

    var body: some View {
        ContentUnavailableView {
            #if os(iOS)
            Label {
                Text(self.title)
                    .font(OpenClawChatTypography.display(size: 22, weight: .semibold, relativeTo: .title2))
                    .foregroundStyle(Color(uiColor: OpenClawIOSBrand.strongText))
                    .padding(.top, -self.titleLift)
                    .accessibilityAddTraits(.isHeader)
            } icon: {
                Image(systemName: self.systemImage)
                    .symbolVariant(.fill)
                    .foregroundStyle(Color(uiColor: OpenClawIOSBrand.tertiaryText))
            }
            #else
            Label(self.title, systemImage: self.systemImage)
                .font(OpenClawChatTypography.headline)
            #endif
        } description: {
            if let message {
                Text(message)
                    #if os(iOS)
                        .font(OpenClawChatTypography.body(size: 16, weight: .regular, relativeTo: .callout))
                        .foregroundStyle(Color(uiColor: OpenClawIOSBrand.secondaryText))
                    #else
                        .font(OpenClawChatTypography.body)
                    #endif
            }
        } actions: {
            if let actionTitle, let action {
                #if os(iOS)
                ZStack {
                    // The touch area around the capsule, for the same action; VoiceOver reads the capsule only.
                    Button(action: action) {
                        Color.clear.contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .accessibilityHidden(true)
                    Button(action: action) {
                        Text(actionTitle)
                            .font(OpenClawChatTypography.display(size: 15, weight: .semibold, relativeTo: .subheadline))
                            .padding(.horizontal, 4)
                    }
                    .buttonStyle(.bordered)
                    .buttonBorderShape(.capsule)
                    .tint(Color(uiColor: OpenClawIOSBrand.text))
                    .padding(.vertical, Self.touchOutset)
                    .padding(.horizontal, Self.touchSideOutset)
                }
                .fixedSize()
                .padding(.top, (self.message == nil ? Self.underTitle : Self.underHelp) - Self.touchOutset)
                #else
                Button(action: action) {
                    Text(actionTitle)
                        .font(OpenClawChatTypography.body(size: 15, weight: .semibold, relativeTo: .subheadline))
                }
                .buttonStyle(.borderedProminent)
                .tint(OpenClawChatTheme.accent)
                .controlSize(.large)
                #endif
            }
        }
    }
}

struct ChatNoticeBanner: View {
    let systemImage: String
    let title: String
    let message: String
    let tint: Color
    let dismiss: () -> Void
    let refresh: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: self.systemImage)
                .font(OpenClawChatTypography.display(size: 15, weight: .semibold, relativeTo: .subheadline))
                .foregroundStyle(self.tint)
                .padding(.top, 1)

            VStack(alignment: .leading, spacing: 3) {
                Text(self.title)
                    .font(OpenClawChatTypography.captionSemiBold)

                Text(self.message)
                    .font(OpenClawChatTypography.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }

            Spacer(minLength: 0)

            Button(action: self.refresh) {
                Image(systemName: "arrow.clockwise")
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .help("Refresh")

            Button(action: self.dismiss) {
                Image(systemName: "xmark")
            }
            .buttonStyle(.plain)
            .foregroundStyle(.secondary)
            .help("Dismiss")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(OpenClawChatTheme.subtleCard)
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .strokeBorder(Color.white.opacity(0.12), lineWidth: 1)))
    }
}
