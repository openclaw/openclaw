import SwiftUI

struct ChatReplyPreview: View {
    @Environment(OpenClawChatViewModel.self) private var model: OpenClawChatViewModel?
    let target: OpenClawChatReplyTarget
    let onCancel: () -> Void

    var body: some View {
        let senderLabel = self.target.displaySender(in: self.model)
        let preview = ChatReplyQuote.previewText(self.target.text)
        HStack(spacing: 6) {
            Image(systemName: "message")
                .foregroundStyle(.secondary)
            if let avatar = target.avatar {
                ChatReplyAvatar(source: avatar, name: senderLabel)
            }
            Text(String(format: String(localized: "Replying to %@"), senderLabel))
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

#if os(iOS)
struct ChatReplyPill: View {
    @Environment(OpenClawChatViewModel.self) private var model: OpenClawChatViewModel?
    let target: OpenClawChatReplyTarget
    let onCancel: () -> Void
    @ScaledMetric(relativeTo: .subheadline) private var height = ChatActivityPillMetrics.height

    var body: some View {
        let senderLabel = self.target.displaySender(in: self.model)
        HStack(spacing: 4) {
            Image(systemName: "arrow.turn.up.left")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(.secondary)
                .accessibilityHidden(true)
            if let avatar = target.avatar {
                ChatReplyAvatar(source: avatar, name: senderLabel)
            }
            Text(String(format: String(localized: "Replying to %@"), senderLabel))
                .font(OpenClawChatTypography.footnoteSemiBold)
                .lineLimit(1)
                .truncationMode(.tail)
            if self.target.isExcerpt {
                Text(verbatim: ChatReplyQuote.previewText(self.target.text).text)
                    .font(OpenClawChatTypography.footnote)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Button(action: self.onCancel) {
                Image(systemName: "xmark")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.secondary)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .padding(.vertical, -ChatActivityPillMetrics.hitOutset)
            .padding(.horizontal, -4)
            .fixedSize()
            .buttonStyle(.plain)
            .accessibilityLabel(String(localized: "Cancel reply"))
            .accessibilityIdentifier("chat-reply-pill-cancel")
        }
        .padding(.leading, 10)
        .frame(minHeight: max(ChatActivityPillMetrics.minimumHeight, self.height))
        .modifier(ChatReplyPillSurface())
        .padding(.vertical, ChatActivityPillMetrics.hitOutset)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat-reply-pill")
    }
}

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
