import SwiftUI

extension OpenClawChatView {
    enum Layout {
        static let newTurnAnchor = UnitPoint(x: 0.5, y: ChatReadingPolicy.turnAnchor)
        static let liveEdgeThreshold: CGFloat = 48
        #if os(macOS)
        static let outerPaddingVertical: CGFloat = 0
        static let swarmPaddingVertical: CGFloat = 8
        static let stackSpacing: CGFloat = 0
        static let messageSpacing: CGFloat = 6
        static let messageListPaddingTop: CGFloat = 12
        static let messageListPaddingBottom: CGFloat = 16
        #else
        static let outerPaddingVertical: CGFloat = 6
        static let swarmPaddingVertical: CGFloat = 0
        static let stackSpacing: CGFloat = 6
        static let messageSpacing: CGFloat = 12
        static let messageListPaddingTop: CGFloat = 10
        static let messageListPaddingBottom: CGFloat = 6
        #endif
    }
}

extension OpenClawChatView {
    func speechChipIsPreparing(
        _ speech: OpenClawChatSpeechController,
        messageID: UUID) -> Bool?
    {
        switch speech.phase {
        case let .preparing(id) where id == messageID:
            true
        case let .speaking(id) where id == messageID:
            false
        default:
            nil
        }
    }

    #if os(iOS)
    @ViewBuilder
    func listCellContent(
        _ cell: ChatAssistantListCell,
        transcript: ChatTranscriptPresentation,
        inputs: ChatRowPassInputs) -> some View
    {
        if let part = cell.part {
            if case let .row(.message(message)) = part, message.isInterruptedReply, message.presentationOwnsFooter {
                VStack(alignment: .leading, spacing: 6) {
                    if !message.content.isEmpty {
                        self.runPart(part, metadata: transcript.metadata, inputs: inputs)
                    }
                    Label(String(localized: "Interrupted"), systemImage: "stop.circle")
                        .font(OpenClawChatTypography.transcriptBody)
                        .foregroundStyle(.secondary)
                        .accessibilityIdentifier("chat-interrupted")
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                self.runPart(part, metadata: transcript.metadata, inputs: inputs)
            }
        } else {
            self.liveAssistantContent(transcript).chatBehaviorProbe(.runTail)
        }
    }
    #endif

    @ViewBuilder
    func runPart(
        _ part: ChatAssistantRunGroup.Part,
        metadata: [UUID: ChatMessageMetadata],
        inputs: ChatRowPassInputs,
        desktopActionGroup: ChatAssistantRunGroup? = nil) -> some View
    {
        switch part {
        case let .row(row):
            let content = self.transcriptRow(
                row,
                metadata: metadata,
                inputs: inputs,
                desktopActionGroup: desktopActionGroup)
            #if os(iOS)
            content
                .overlay { ChatReplyOriginalHighlight(rowID: row.id, scroll: self.scroll) }
                .chatBehaviorProbe(.row(row))
            #else
            content.id(row.id).chatBehaviorProbe(.row(row))
            #endif
        case let .tool(tool):
            ChatToolActivityList(items: [ChatToolActivityItem(live: tool)])
                .padding(.vertical, 4)
        }
    }
}

/// Row inputs read from the view model once per transcript pass, not once per row.
struct ChatRowPassInputs {
    let contextWindowTokens: Int?
    /// Each row looks up its own run instead of filtering every live call.
    let liveToolCalls: [String: [OpenClawChatPendingToolCall]]
    /// Messages other people wrote in a shared chat, by row.
    var peers: [UUID: ChatPeerPlacement] = [:]
    /// "↩ name" lines by the row that shows them.
    var replyLines: [UUID: ChatReplyLine] = [:]
    /// Consecutive messages forwarded from one chat, by row.
    var forwarded: [UUID: ChatForwardedPlacement] = [:]
    var actionSources: [OpenClawChatMessage]

    var forHistoricalText: Self {
        var inputs = self
        inputs.actionSources = []
        return inputs
    }

    func actionMessage(for message: OpenClawChatMessage) -> OpenClawChatMessage {
        guard message.presentationBlockIndex != nil else { return message }
        return self.actionSources.first { $0.id == message.id } ?? message
    }

    func isOwn(_ message: OpenClawChatMessage) -> Bool {
        message.role.lowercased() == "user" && self.peers[message.presentationID] == nil
    }

    #if os(iOS)
    func isOwnMessage(_ cell: ChatAssistantListCell) -> Bool {
        guard case let .row(.message(message)) = cell.part else { return false }
        return self.isOwn(message)
    }
    #endif

    @MainActor
    func tools(for message: OpenClawChatMessage, model: OpenClawChatViewModel) -> [OpenClawChatPendingToolCall] {
        guard let run = message.workRunID, let calls = self.liveToolCalls[run] else { return [] }
        #if os(iOS)
        if message.content.contains(where: \.isToolCall) {
            return message.content.compactMap { block in
                guard block.isToolCall, let id = block.id,
                      let call = model.turnToolCallsById[id], call.runID == run else { return nil }
                return call
            }
        }
        #endif
        return calls
    }

    static func liveToolCallsByRun(_ calls: [OpenClawChatPendingToolCall]) -> [String: [OpenClawChatPendingToolCall]] {
        var byRun: [String: [OpenClawChatPendingToolCall]] = [:]
        for call in calls {
            guard let runID = call.runID else { continue }
            byRun[runID, default: []].append(call)
        }
        return byRun
    }
}

/// Keep frequently changing run telemetry outside the transcript's observation scope.
struct ChatRunStatusContent<Content: View>: View {
    @ViewBuilder var content: () -> Content

    var body: some View {
        self.content()
    }
}

#if os(iOS)
struct ChatTimelineChange: ViewModifier {
    let viewModel: OpenClawChatViewModel
    let action: (UInt64, UInt64) -> Void

    func body(content: Content) -> some View {
        content.onChange(of: self.viewModel.timelineRevision, self.action)
    }
}

/// The working line leaves with a fade, as it came in. Only when the claw alone goes: a reply that
/// replaces live text in the same pass keeps its unanimated swap.
struct ChatWorkingLineExit: ViewModifier {
    let working: Bool
    let answer: Bool

    init(_ working: Bool, answer: Bool) {
        self.working = working
        self.answer = answer
    }

    func body(content: Content) -> some View {
        content.transaction(value: self.working && !self.answer) { transaction in
            if !self.working, transaction.animation == nil { transaction.animation = .easeOut(duration: 0.2) }
        }
    }
}
#endif

/// Owns the observation of the paced words; its parent only observes live-content shape.
struct ChatLiveAssistantText<Content: View>: View {
    let viewModel: OpenClawChatViewModel
    @ViewBuilder var content: (String) -> Content

    var body: some View {
        if let text = self.viewModel.displayedStreamingAssistantText {
            self.content(text)
        }
    }
}
