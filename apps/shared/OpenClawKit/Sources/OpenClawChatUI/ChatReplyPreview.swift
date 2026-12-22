import SwiftUI

struct ChatReplyPreview: View {
    let target: OpenClawChatReplyTarget
    let onCancel: () -> Void

    var body: some View {
        let preview = ChatReplyQuote.previewText(self.target.text)
        HStack(spacing: 6) {
            Image(systemName: "message")
                .foregroundStyle(.secondary)
            Text(String(format: String(localized: "Replying to %@"), self.target.senderLabel))
                .font(OpenClawChatTypography.captionSemiBold)
                .lineLimit(1)
            Text(preview.text + (preview.isTruncated ? "..." : ""))
                .font(OpenClawChatTypography.caption)
                .foregroundStyle(.secondary)
                .lineLimit(1)
            Spacer(minLength: 4)
            Button(action: self.onCancel) {
                Image(systemName: "xmark")
                    .font(OpenClawChatTypography.captionSemiBold)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(String(localized: "Cancel reply"))
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(OpenClawChatTheme.accent.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
    }
}

/// The message you are replying to, as a pill above the composer: "↩ Replying to obviyus ✕". The ✕ cancels.
struct ChatReplyPill: View {
    let viewModel: OpenClawChatViewModel

    var body: some View {
        #if os(iOS)
        // No reply draws nothing, so the screenshot hook hangs off a view that is always there.
        ZStack {
            Color.clear.frame(height: 0).task(id: self.viewModel.messages.count) { self.openScreenshotReply() }
            self.pill
        }
        #endif
    }

    #if os(iOS)
    @ViewBuilder
    private var pill: some View {
        if let target = self.viewModel.replyTarget {
            HStack {
                HStack(spacing: 6) {
                    Image(systemName: "arrow.turn.up.left")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(.secondary)
                        .accessibilityHidden(true)
                    Text(String(format: String(localized: "Replying to %@"), target.senderLabel))
                        .font(OpenClawChatTypography.footnoteSemiBold)
                        .lineLimit(1)
                        .truncationMode(.tail)
                    if target.isExcerpt {
                        Text(verbatim: ChatReplyQuote.previewText(target.text).text)
                            .font(OpenClawChatTypography.footnote)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    Button { self.viewModel.clearReplyTarget() } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(.secondary)
                            .frame(width: 28, height: 28)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(String(localized: "Cancel reply"))
                    .accessibilityIdentifier("chat-reply-pill-cancel")
                }
                .padding(.leading, 12)
                .padding(.trailing, 4)
                .frame(minHeight: 36)
                .modifier(ChatReplyPillSurface())
                Spacer(minLength: 0)
            }
            .padding(.bottom, 6)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("chat-reply-pill")
        }
    }

    /// Screenshots start replying to a loaded message: `--openclaw-reply-to <transcript message ID>`.
    private func openScreenshotReply() {
        let arguments = ProcessInfo.processInfo.arguments
        guard self.viewModel.replyTarget == nil, let flag = arguments.firstIndex(of: "--openclaw-reply-to"),
              flag + 1 < arguments.count,
              let message = self.viewModel.messages.first(where: { $0.transcriptMessageID == arguments[flag + 1] })
        else { return }
        self.viewModel.setReplyTarget(message, assistantName: nil)
    }
    #endif
}

#if os(iOS)

private struct ChatReplyPillSurface: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            content.glassEffect(.regular, in: .capsule)
        } else {
            content.background(.regularMaterial, in: Capsule())
        }
    }
}
#endif
