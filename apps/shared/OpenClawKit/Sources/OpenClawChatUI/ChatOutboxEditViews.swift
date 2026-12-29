import SwiftUI

public typealias OpenClawChatSubmissionPolicy = @MainActor (OpenClawChatViewModel) -> Bool
public typealias OpenClawChatRetryPolicy = @MainActor (OpenClawChatViewModel) -> OpenClawChatRetryAuthorization?

extension EnvironmentValues {
    @Entry public var openClawChatAllowsSubmission: OpenClawChatSubmissionPolicy?
    @Entry public var openClawChatAllowsRetry: OpenClawChatRetryPolicy?
}

extension OpenClawChatViewModel {
    public func allowsDraftSend(isSelectableDraft: (@MainActor (String) -> Bool)?) -> Bool {
        !self.ownsNewChatDraft || isSelectableDraft?(self.sessionKey) != false
    }
}

/// Message-menu actions for a row the outbox still owns.
struct ChatOutboxMessageActions: View {
    @Environment(\.openClawChatAllowsRetry) private var allowsRetry
    let viewModel: OpenClawChatViewModel
    let messageID: UUID
    let state: OpenClawChatOutboxMessageState
    let onEdit: () -> Void

    func retryAction(allowing allowsRetry: OpenClawChatRetryPolicy?) -> (@MainActor () -> Void)? {
        let policy = allowsRetry ?? { _ in .standard }
        guard self.state.isFailed, let authorization = policy(self.viewModel) else { return nil }
        let session = self.viewModel.currentSessionSnapshot()
        return { [viewModel, messageID] in
            guard viewModel.isCurrentSession(session) else { return }
            viewModel.retryOutboxMessage(messageID, authorization: authorization, allowing: allowsRetry)
        }
    }

    var body: some View {
        if let retry = self.retryAction(allowing: self.allowsRetry) {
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
