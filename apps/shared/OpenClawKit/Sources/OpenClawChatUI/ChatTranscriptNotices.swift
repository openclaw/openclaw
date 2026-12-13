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

struct ChatNoticeCard: View {
    let systemImage: String
    let title: String
    let message: String?
    let actionTitle: String?
    let action: (() -> Void)?

    var body: some View {
        ContentUnavailableView {
            #if os(iOS)
            // Like the app's other empty pages: a 22 pt title over a 15 pt line, and the system's symbol size.
            Label {
                Text(self.title)
                    .font(OpenClawChatTypography.display(size: 22, weight: .semibold, relativeTo: .title2))
            } icon: {
                Image(systemName: self.systemImage)
            }
            #else
            Label(self.title, systemImage: self.systemImage)
                .font(OpenClawChatTypography.headline)
            #endif
        } description: {
            if let message {
                Text(message)
                    #if os(iOS)
                        .font(OpenClawChatTypography.body(
                            size: OpenClawChatTypography.transcriptBodySize,
                            weight: .regular,
                            relativeTo: .subheadline))
                    #else
                        .font(OpenClawChatTypography.body)
                    #endif
            }
        } actions: {
            if let actionTitle, let action {
                Button(action: action) {
                    Text(actionTitle)
                        .font(OpenClawChatTypography.body(size: 15, weight: .semibold, relativeTo: .subheadline))
                }
                .buttonStyle(.borderedProminent)
                #if os(iOS)
                .tint(OpenClawChatTheme.prominentFill)
                .foregroundStyle(OpenClawChatTheme.prominentForeground)
                #else
                .tint(OpenClawChatTheme.accent)
                #endif
                .controlSize(.large)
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
