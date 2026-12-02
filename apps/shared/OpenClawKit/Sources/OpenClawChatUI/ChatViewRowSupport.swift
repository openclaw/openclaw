import SwiftUI

extension OpenClawChatView {
    enum Layout {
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
