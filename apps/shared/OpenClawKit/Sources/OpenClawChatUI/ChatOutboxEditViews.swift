import SwiftUI

extension EnvironmentValues {
    @Entry public var openClawChatAllowsSubmission: Bool = true
    @Entry public var openClawChatIsSelectableDraft: (@MainActor (String) -> Bool)?
}

extension OpenClawChatViewModel {
    public func allowsDraftSend(isSelectableDraft: (@MainActor (String) -> Bool)?) -> Bool {
        !self.ownsNewChatDraft || isSelectableDraft?(self.sessionKey) != false
    }
}

/// Message-menu actions for a row the outbox still owns.
struct ChatOutboxMessageActions: View {
    @Environment(\.openClawChatIsSelectableDraft) private var isSelectableDraft
    let viewModel: OpenClawChatViewModel
    let messageID: UUID
    let state: OpenClawChatOutboxMessageState
    let onEdit: () -> Void

    func retryAction(isSelectableDraft: (@MainActor (String) -> Bool)?) -> (@MainActor () -> Void)? {
        guard self.state.isFailed,
              self.viewModel.allowsDraftSend(isSelectableDraft: isSelectableDraft) else { return nil }
        return { [viewModel, messageID] in
            guard viewModel.allowsDraftSend(isSelectableDraft: isSelectableDraft) else { return }
            viewModel.retryOutboxMessage(messageID)
        }
    }

    var body: some View {
        if let retry = self.retryAction(isSelectableDraft: self.isSelectableDraft) {
            Button(action: retry) {
                chatActionLabel("Try Again", systemImage: "arrow.clockwise")
            }
            #if os(iOS)
            .accessibilityHint(
                    Text("Sends this message again. It may arrive twice if it already went through."),
                    isEnabled: self.state == .failed(reason: OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError))
            #endif
        }
        if self.viewModel.canEditOutboxMessage(self.messageID) {
            Button {
                self.viewModel.editOutboxMessage(self.messageID)
                self.onEdit()
            } label: {
                chatActionLabel("Edit", systemImage: "pencil")
            }
        }
        // In-flight sends may still reach canonical history; hiding them
        // would make a real send look as though it had been cancelled.
        if !self.state.preventsDeletion {
            Button(role: .destructive) {
                self.viewModel.deleteOutboxMessage(self.messageID)
            } label: {
                #if os(iOS)
                chatActionLabel(self.state.isFailed ? Text("Discard") : Text("Delete"), systemImage: "trash")
                #else
                chatActionLabel("Delete", systemImage: "trash")
                #endif
            }
        }
    }
}

/// Says why a rejected message is back in the composer.
struct ChatComposerRestoredNotice: View {
    let text: String

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: "arrow.uturn.backward.circle")
                .foregroundStyle(OpenClawChatTheme.warning)
                .accessibilityHidden(true)
            Text(self.text)
                .font(OpenClawChatTypography.caption)
                .foregroundStyle(.secondary)
                .lineLimit(3)
        }
        .padding(.horizontal, 14)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("chat-composer-restored-notice")
    }
}
