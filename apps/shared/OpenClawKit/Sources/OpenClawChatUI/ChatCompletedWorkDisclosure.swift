import SwiftUI

#if os(iOS)
extension ChatTranscriptRow.CompletedWork {
    /// What the open disclosure lists, under the same display options as the transcript.
    func disclosureRows(options: OpenClawChatDisplayOptions) -> [ChatTranscriptRow] {
        let parts = self.messages.flatMap(\.workPresentationParts).map(ChatTranscriptRow.message)
        return ChatTranscriptRow.coalescingActivityRuns(
            ChatTranscriptRow.hidingProgressUpdates(in: parts, options: options),
            isMessageVisible: { options.isMessageVisible($0, activeRunIDs: []) })
    }
}
#endif

struct ChatCompletedWorkDisclosure<Content: View>: View {
    let work: ChatTranscriptRow.CompletedWork
    #if os(iOS)
    let displayOptions: OpenClawChatDisplayOptions
    #endif
    @ViewBuilder let messageContent: (OpenClawChatMessage) -> Content
    // periphery:ignore - Read and written through $isExpanded; Xcode 27 omits the projected-binding reference.
    @State private var isExpanded = false

    var body: some View {
        DisclosureGroup(isExpanded: self.$isExpanded) {
            VStack(alignment: .leading, spacing: 12) {
                #if os(iOS)
                ForEach(self.work.disclosureRows(options: self.displayOptions)) { row in
                    switch row {
                    case let .message(message):
                        self.messageContent(message)
                    case let .completedWork(group):
                        self.activityGroup(group)
                    default:
                        EmptyView()
                    }
                }
                #else
                ForEach(self.work.messages, id: \.presentationID, content: self.messageContent)
                #endif
            }
            .padding(.top, 8)
            #if os(iOS)
            .environment(\.openClawChatReasoningInline, true)
            #endif
        } label: {
            Text(ChatCompletedWorkSummary.label(work: self.work))
                #if os(iOS)
                    .font(OpenClawChatTypography.transcriptWork)
                #else
                    .font(OpenClawChatTypography.caption)
                    .fixedSize(horizontal: false, vertical: true)
                    .foregroundStyle(.secondary)
                #endif
        }
        #if os(iOS)
        .disclosureGroupStyle(ChatInlineDisclosureStyle())
        #endif
        .accessibilityIdentifier("chat-completed-work-\(self.work.anchorID)")
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    #if os(iOS)
    private func activityGroup(_ group: ChatTranscriptRow.CompletedWork) -> some View {
        let items = group.messages.flatMap { ChatToolActivity.items(message: $0) }
        let commands = ChatCompletedWorkSummary.isCommandGroup(items)
        return DisclosureGroup {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(group.messages, id: \.presentationID, content: self.messageContent)
            }
            .padding(.leading, commands ? 24 : 0)
            .overlay(alignment: .leading) {
                if commands {
                    Rectangle().fill(Color(uiColor: .separator))
                        .frame(width: 1.5)
                        .padding(.leading, 7)
                        .padding(.vertical, 8)
                        .accessibilityHidden(true)
                }
            }
        } label: {
            Text(verbatim: ChatCompletedWorkSummary.headline(items))
                .font(OpenClawChatTypography.transcriptWork)
        }
        .disclosureGroupStyle(ChatInlineDisclosureStyle(header: .activity))
    }
    #endif
}
