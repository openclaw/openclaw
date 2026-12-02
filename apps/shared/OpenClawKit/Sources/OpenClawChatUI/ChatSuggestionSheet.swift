#if os(iOS)
import SwiftUI

/// The owner decides a suggestion: dismiss it, take it into the composer to edit, queue it, or
/// send it now. One close button at the top; dismissing the suggestion is a labeled action, so the
/// two never look alike.
@available(iOS 26.0, *)
struct ChatSuggestionSheet: View {
    let viewModel: OpenClawChatViewModel
    let suggestionID: String
    @Environment(\.dismiss) private var dismiss
    @ScaledMetric(relativeTo: .footnote) private var avatarSize: CGFloat = 16
    /// The sheet's height with all of its content shown; a long suggestion grows up to the large detent.
    @State private var fittedHeight: CGFloat?

    private var suggestion: OpenClawSessionSuggestion? {
        self.viewModel.sessionParticipation.suggestions.pending.first { $0.id == self.suggestionID }
    }

    var body: some View {
        NavigationStack {
            Group {
                if let suggestion {
                    ScrollView {
                        Text(verbatim: suggestion.text)
                            .font(OpenClawChatTypography.body)
                            .foregroundStyle(OpenClawChatTheme.assistantText)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(16)
                            .background(
                                OpenClawChatTheme.subtleCard,
                                in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                            .textSelection(.enabled)
                            .padding(.horizontal, 16)
                            .padding(.top, 4)
                    }
                    .safeAreaBar(edge: .bottom) { self.actions(suggestion) }
                    .onScrollGeometryChange(for: CGFloat.self) {
                        $0.contentSize.height + $0.contentInsets.top + $0.contentInsets.bottom
                    } action: { _, height in
                        if height > 0 { self.fittedHeight = height }
                    }
                } else {
                    Color.clear
                }
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                OpenClawSheetCloseItem(identifier: "chat-suggestion-sheet-close") { self.dismiss() }
                ToolbarItem(placement: .principal) { self.header }
            }
        }
        .tint(.primary)
        .presentationDetents([.height(self.fittedHeight ?? 300), .large])
        .presentationDragIndicator(.visible)
        .accessibilityIdentifier("chat-suggestion-sheet")
        // Decided here or elsewhere, the suggestion is gone; so is its sheet.
        .onChange(of: self.suggestion == nil) { _, gone in if gone { self.dismiss() } }
    }

    private var header: some View {
        VStack(spacing: 1) {
            Text("Suggestion")
                .font(OpenClawChatTypography.headline)
            if let author = self.suggestion?.author {
                HStack(spacing: 5) {
                    Text(verbatim: String(author.displayName.prefix(1)).uppercased())
                        .font(OpenClawChatTypography.avatar(size: 8))
                        .foregroundStyle(.white)
                        .frame(width: self.avatarSize, height: self.avatarSize)
                        .background(Circle().fill(OpenClawChatTheme.muted))
                        .accessibilityHidden(true)
                    Text(String(format: String(localized: "From %@"), author.displayName))
                        .font(OpenClawChatTypography.caption)
                        .foregroundStyle(OpenClawChatTheme.muted)
                        .lineLimit(1)
                }
            }
        }
        .accessibilityElement(children: .combine)
    }

    private func actions(_ suggestion: OpenClawSessionSuggestion) -> some View {
        let busy = self.viewModel.sessionParticipation.suggestions.resolving.contains(suggestion.id)
        return GlassEffectContainer(spacing: 6) {
            HStack(spacing: 6) {
                Button { self.resolve(suggestion, "dismiss") } label: { Self.title("Dismiss") }
                    .buttonStyle(.glass)
                    .accessibilityIdentifier("chat-suggestion-dismiss")
                Button { self.resolve(suggestion, "edit") } label: {
                    Image(systemName: "pencil")
                        .accessibilityLabel(Text("Edit"))
                }
                .buttonStyle(.glass)
                .buttonBorderShape(.circle)
                .accessibilityIdentifier("chat-suggestion-edit")
                Spacer(minLength: 0)
                Button { self.resolve(suggestion, "queue") } label: { Self.title("Queue") }
                    .buttonStyle(.glass)
                    .accessibilityIdentifier("chat-suggestion-queue")
                Button { self.resolve(suggestion, "send") } label: { Self.title("Send now") }
                    .buttonStyle(.glassProminent)
                    .tint(OpenClawChatTheme.prominentFill)
                    .foregroundStyle(OpenClawChatTheme.prominentForeground)
                    .accessibilityIdentifier("chat-suggestion-send")
            }
            .controlSize(.large)
            .font(OpenClawChatTypography.body)
            .disabled(busy)
        }
        .padding(.horizontal, 12)
        .padding(.bottom, 8)
    }

    /// One line, at its full width: the four actions share the row and none wraps.
    private static func title(_ key: LocalizedStringKey) -> some View {
        Text(key).lineLimit(1).fixedSize()
    }

    private func resolve(_ suggestion: OpenClawSessionSuggestion, _ resolution: String) {
        Task {
            if await self.viewModel.resolveSessionSuggestion(suggestion, resolution: resolution) {
                self.dismiss()
            }
        }
    }
}
#endif
