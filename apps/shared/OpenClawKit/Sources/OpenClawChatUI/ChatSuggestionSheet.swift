#if os(iOS)
import SwiftUI

/// The owner decides a suggestion: send it now or queue it, take it into the composer to edit, or
/// dismiss it. Close (top left) leaves it waiting; Edit sits top right; Send now and Queue float at the
/// bottom, with Dismiss in their menu, so closing and dismissing never look alike.
@available(iOS 26.0, *)
struct ChatSuggestionSheet: View {
    let viewModel: OpenClawChatViewModel
    let suggestionID: String
    @Environment(\.dismiss) private var dismiss
    @ScaledMetric(relativeTo: .caption) private var avatarSize: CGFloat = 18
    /// The resolution waiting for the Gateway, so its button shows the wait.
    @State private var pending: String?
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
                if let suggestion { self.editItem(suggestion) }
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
                // "From <avatar> <name>", the avatar centered on the line, as over the author's messages.
                HStack(spacing: 4) {
                    Text("From")
                    // Drawn as its own layer: the toolbar's vibrancy otherwise lightens the disc in dark
                    // mode and darkens it in light, away from the color the chat shows.
                    OpenClawChatPersonInitials(
                        name: author.displayName,
                        hue: OpenClawChatParticipantColors.hue(for: author.id),
                        size: self.avatarSize)
                        .drawingGroup()
                    Text(verbatim: author.displayName)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
                .font(OpenClawChatTypography.caption)
                .foregroundStyle(OpenClawChatTheme.muted)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }

    /// Edit takes the text into your composer; it lives with the sheet's toolbar, not with the decision.
    private func editItem(_ suggestion: OpenClawSessionSuggestion) -> some ToolbarContent {
        ToolbarItem(placement: .primaryAction) {
            Button { self.resolve(suggestion, "edit") } label: {
                Image(systemName: "pencil")
                    .accessibilityLabel(Text("Edit in composer"))
            }
            .disabled(self.isResolving(suggestion))
            .accessibilityIdentifier("chat-suggestion-edit")
        }
    }

    /// One decision at the bottom: Send now, with Queue beside it. Dismissing the suggestion waits in
    /// the menu, as Delete does on an automation.
    private func actions(_ suggestion: OpenClawSessionSuggestion) -> some View {
        GlassEffectContainer(spacing: 10) {
            HStack(spacing: 10) {
                Button { self.resolve(suggestion, "queue") } label: {
                    self.label("Queue", resolution: "queue")
                }
                .buttonStyle(.glass)
                .accessibilityIdentifier("chat-suggestion-queue")
                Button { self.resolve(suggestion, "send") } label: {
                    self.label("Send now", resolution: "send")
                }
                .buttonStyle(.glassProminent)
                .tint(OpenClawChatTheme.prominentFill)
                .foregroundStyle(OpenClawChatTheme.prominentForeground)
                .accessibilityIdentifier("chat-suggestion-send")
                Menu {
                    Button(role: .destructive) { self.resolve(suggestion, "dismiss") } label: {
                        Label { Text("Dismiss suggestion") } icon: { Image(systemName: "minus.circle") }
                    }
                    .accessibilityIdentifier("chat-suggestion-dismiss")
                } label: {
                    Image(systemName: "ellipsis")
                        .font(OpenClawChatTypography.headline)
                        .frame(width: 22, height: 22)
                }
                .accessibilityLabel(Text("More"))
                .accessibilityIdentifier("chat-suggestion-more")
                .buttonStyle(.glass)
                .buttonBorderShape(.circle)
            }
            .buttonBorderShape(.capsule)
            .controlSize(.large)
            .disabled(self.isResolving(suggestion))
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 6)
    }

    /// The tapped action keeps its width and shows a spinner in place of its title while it waits.
    private func label(_ title: LocalizedStringKey, resolution: String) -> some View {
        Text(title)
            .font(OpenClawChatTypography.headline)
            .opacity(self.pending == resolution ? 0 : 1)
            .overlay { if self.pending == resolution { ProgressView() } }
            .frame(maxWidth: .infinity)
    }

    private func isResolving(_ suggestion: OpenClawSessionSuggestion) -> Bool {
        self.viewModel.sessionParticipation.suggestions.resolving.contains(suggestion.id)
    }

    private func resolve(_ suggestion: OpenClawSessionSuggestion, _ resolution: String) {
        self.pending = resolution
        Task {
            let resolved = await self.viewModel.resolveSessionSuggestion(suggestion, resolution: resolution)
            self.pending = nil
            if resolved { self.dismiss() }
        }
    }
}
#endif
