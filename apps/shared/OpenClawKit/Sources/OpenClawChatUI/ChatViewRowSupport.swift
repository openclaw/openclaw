import SwiftUI

extension OpenClawChatView {
    enum Layout {
        static let runContentSpacing: CGFloat = 8
        #if os(iOS)
        /// Ignore the clear footer below the last transcript row.
        static let liveEdgeThreshold = messageListPaddingBottom + 1
        #else
        static let newTurnAnchor = UnitPoint(x: 0.5, y: 0.18)
        static let liveEdgeThreshold: CGFloat = 48
        #endif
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
        inputs: ChatRowPassInputs,
        isHistorical: Bool) -> some View
    {
        if let part = cell.part {
            self.runPart(
                part,
                metadata: transcript.metadata,
                inputs: inputs,
                isGrouped: cell.group.runID != nil,
                answerID: cell.group.answerID,
                isHistorical: isHistorical)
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
        isGrouped: Bool,
        answerID: UUID?,
        isHistorical: Bool = false) -> some View
    {
        switch part {
        case let .row(row):
            self.transcriptRow(
                row,
                metadata: metadata,
                inputs: inputs,
                isGrouped: isGrouped,
                answerID: answerID,
                isHistorical: isHistorical)
                .id(row.id)
                .chatBehaviorProbe(.row(row))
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
    let working: Bool
    let answer: Bool
    @ViewBuilder var content: () -> Content

    var body: some View {
        self.content()
            #if os(iOS)
            // Fade the working line, not the List replacing live output with its receipt.
                .transaction(value: self.working && !self.answer) { transaction in
                    if !self.working, transaction.animation == nil { transaction.animation = .easeOut(duration: 0.2) }
                }
            #endif
    }
}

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

#if os(iOS)
struct ChatNativeTranscriptFooter: View {
    var body: some View {
        Color.clear
            .frame(height: OpenClawChatView.Layout.messageListPaddingBottom + 1)
            .listRowInsets(EdgeInsets())
            .listRowSeparator(.hidden)
            .listRowBackground(Color.clear)
    }
}

struct ChatNativeTranscriptRows<Content: View>: View {
    let end: ChatAssistantListCell.LiveEnd
    let spacing: ChatRowSpacing
    let readingPosition: ChatReadingPosition
    let showsAvatar: Bool
    let showsWorking: Bool
    let statusRoom: (run: String, height: CGFloat)?
    let hasAnswer: Bool
    let hasPendingTool: Bool
    @ViewBuilder let content: (ChatAssistantListCell) -> Content

    var body: some View {
        ForEach(self.end.history) { cell in self.row(cell) }
        if self.end.live != nil || self.end.settledAnswer != nil {
            let slots = self.end.slots(hasAnswer: self.hasAnswer, hasPendingTool: self.hasPendingTool)
            VStack(spacing: 0) {
                if let activity = slots.activity {
                    self.row(activity, replacingWorking: self.end.receipt != nil && slots.tail == nil)
                }
            }
            VStack(spacing: 0) {
                if let tail = slots.tail {
                    let status = self.end.settledAnswer != nil && self.showsWorking ? self.end.live : nil
                    self.row(tail, status: status)
                        .padding(.bottom, status == nil ? self.heldStatusHeight(for: tail) : 0)
                }
            }
        }
    }

    /// Resize the answer and its reserved space together, not in two independently
    /// self-sizing List cells. The working bubble borrowed its hit padding from the row.
    private func heldStatusHeight(for tail: ChatAssistantListCell) -> CGFloat {
        guard let room = self.statusRoom, tail.group.runID == room.run,
              self.end.settledAnswer != nil || !self.showsWorking else { return 0 }
        return max(
            0,
            room.height + OpenClawChatView.Layout.runContentSpacing - ChatTypingIndicatorBubble.inspectionPadding)
    }

    private func row(
        _ cell: ChatAssistantListCell,
        replacingWorking: Bool = false,
        status: ChatAssistantListCell? = nil) -> some View
    {
        let working = (cell.id == .live || status != nil) && self.showsWorking
        // Before any words or another call, the receipt replaces the 44-point working control.
        // Keep its outside margins too: resizing at the bottom resets an active rubber band.
        let workingSlot = working || replacingWorking
        let top = self.spacing.top(cell, workingOnly: workingSlot && !self.hasAnswer && status == nil)
        let bottom = replacingWorking ? OpenClawChatView.Layout.messageSpacing / 2 : self.spacing.bottom(status ?? cell)
        let key = ChatReadingRowKey(cell)
        return Group {
            if cell.group.runID != nil {
                ChatAssistantRunFrame(
                    showsAssistantAvatar: self.showsAvatar,
                    joinsAbove: cell.joinsAbove,
                    joinsBelow: (status ?? cell).joinsBelow && !replacingWorking)
                {
                    self.content(cell)
                    if let status { self.content(status) }
                }
            } else if let status {
                VStack(alignment: .leading, spacing: OpenClawChatView.Layout.runContentSpacing) {
                    self.content(cell)
                    self.content(status)
                }
            } else {
                self.content(cell)
            }
        }
        .padding(.top, top)
        // A List clips hit testing at the cell edge. Give the live control the existing bottom margin.
        .padding(.bottom, bottom - (workingSlot ? ChatTypingIndicatorBubble.inspectionPadding : 0))
        .background(ChatReadingRowMarker(
            key: key,
            owner: self.readingPosition,
            isLiveAnswer: cell.id == .live))
        .environment(\.openClawReadingAnswerRun, key.answerRun)
    }
}
#endif
