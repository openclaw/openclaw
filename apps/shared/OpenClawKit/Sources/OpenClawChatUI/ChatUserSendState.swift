import SwiftUI

#if os(iOS)
/// A user message that hasn't been confirmed yet.
struct ChatUserSendPresentation {
    enum Phase: Equatable {
        /// Leaving the device (saved, sending, or waiting for history to confirm it): dimmed, no time.
        case sending
        /// Saved but held behind a running reply or a closed connection. It waits above the composer, not in
        /// the transcript (`ChatQueuedMessagesStrip`).
        case queued
        /// This device's model is writing the answer; the message is not on its way anywhere.
        case answeringOnDevice
        /// Uploading its attachments right now.
        case uploading
        case notSent
        case deliveryUnknown
    }

    let phase: Phase
    let actions: ChatOutboxMessageActions?
    private(set) var dropped: ChatDroppedInput?

    init(phase: Phase) {
        self.phase = phase
        self.actions = nil
    }

    /// Nil once the outbox has confirmed the message (or never held it).
    @MainActor
    init?(message: OpenClawChatMessage, viewModel: OpenClawChatViewModel, onEdit: @escaping () -> Void = {}) {
        if viewModel.optimisticSendMessageID == message.id {
            // Shown at the Send tap while the send is checked, prepared and saved.
            self.phase = message.content.contains(where: \.isInlineAttachment) ? .uploading : .sending
            self.actions = nil
            return
        }
        guard let state = viewModel.outboxState(for: message.id) else { return nil }
        if viewModel.onDeviceAnsweringMessageID == message.id {
            self.phase = .answeringOnDevice
            self.actions = nil
            return
        }
        let pending: Phase = viewModel.messageQueue.holds(message.id) ? .queued : .sending
        switch state {
        case .queued:
            self.phase = pending
        case .sending:
            self.phase = viewModel.healthOK && message.content.contains(where: \.isInlineAttachment)
                ? .uploading : pending
        case .confirming:
            self.phase = pending
        case let .failed(reason):
            self.phase = reason == OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError
                ? .deliveryUnknown : .notSent
            self.dropped = ChatDroppedInput(error: reason)
        }
        self.actions = state.isFailed ? ChatOutboxMessageActions(
            viewModel: viewModel, messageID: message.id, state: state, onEdit: onEdit) : nil
    }

    @MainActor
    static func queuedContinuations(
        in cells: [ChatAssistantListCell], viewModel: OpenClawChatViewModel) -> Set<ChatAssistantListCell.ID>
    {
        guard viewModel.outboxStatesByMessageID.count > 1 else { return [] }
        var continuations: Set<ChatAssistantListCell.ID> = []
        var previous: ChatAssistantListCell.ID?
        for cell in cells {
            guard case let .row(.message(message))? = cell.part,
                  viewModel.outboxState(for: message.id) != nil,
                  Self(message: message, viewModel: viewModel)?.phase == .queued
            else {
                previous = nil
                continue
            }
            if let previous { continuations.insert(previous) }
            previous = cell.id
        }
        return continuations
    }

    var isPending: Bool {
        self.phase == .sending || self.phase == .queued || self.phase == .uploading
    }
}

/// Only actionable delivery states need a line below the bubble.
struct ChatUserMessageStatus: View {
    let send: ChatUserSendPresentation

    static var queuedLabel: Text {
        Text("Queued")
    }

    init?(send: ChatUserSendPresentation?, queueContinues: Bool = false) {
        if queueContinues, send?.phase == .queued { return nil }
        guard let send, send.phase != .sending, send.phase != .uploading, send.phase != .answeringOnDevice
        else { return nil }
        self.send = send
    }

    var body: some View {
        switch self.send.phase {
        case .sending, .uploading, .answeringOnDevice:
            EmptyView()
        case .queued:
            Self.queuedLabel
                .font(OpenClawChatTypography.footnote)
                .foregroundStyle(.secondary)
        case .notSent, .deliveryUnknown:
            Menu {
                self.send.actions
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "exclamationmark.circle")
                        .accessibilityHidden(true)
                    if let dropped = self.send.dropped {
                        Text(dropped.title)
                            .multilineTextAlignment(.trailing)
                    } else if self.send.phase == .notSent {
                        Text("Not sent")
                    } else {
                        Text("May not have sent")
                    }
                }
                .font(OpenClawChatTypography.footnoteSemiBold)
                .foregroundStyle(.primary)
                .padding(.vertical, 16)
                .contentShape(Rectangle())
                .padding(.vertical, -16)
            }
            .buttonStyle(.plain)
            .menuOrder(.fixed)
        }
    }
}

/// An attachment on its way out. The ring covers transfer and message admission.
struct ChatAttachmentSendOverlay: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let send: ChatUserSendPresentation
    @State private var spins = false

    var body: some View {
        switch self.send.phase {
        case .uploading:
            Circle()
                .trim(from: 0, to: 0.28)
                .stroke(Color.white, style: StrokeStyle(lineWidth: 2.5, lineCap: .round))
                .frame(width: 18, height: 18)
                .rotationEffect(.degrees(self.spins ? 360 : 0))
                .padding(7)
                .background(Circle().fill(Color.black.opacity(0.45)))
                .onAppear {
                    guard !self.reduceMotion else { return }
                    withAnimation(.linear(duration: 0.9).repeatForever(autoreverses: false)) { self.spins = true }
                }
                .accessibilityElement()
                .accessibilityLabel(Text("Uploading"))
        case .sending, .queued, .answeringOnDevice, .notSent, .deliveryUnknown:
            EmptyView()
        }
    }
}
#endif
