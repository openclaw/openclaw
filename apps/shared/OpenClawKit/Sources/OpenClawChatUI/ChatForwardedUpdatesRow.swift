#if os(iOS)
import SwiftUI

extension OpenClawChatMessage {
    /// The source chat of a text-only forwarded update; consecutive updates from one chat share a row.
    var forwardedUpdateKey: String? {
        guard self.role == "assistant", self.isForwardedTurnBoundary,
              let key = ChatPayloadDecoding.trimmedNonEmptyString(
                  self.senderSession?.dictionaryValue?["sessionKey"]?.stringValue),
              self.content.allSatisfy({
                  ChatMessageVisibleText.isVisibleContentType($0.type, role: self.role) &&
                      !$0.isInlineAttachment && $0.preview == nil
              }),
              ChatMessageVisibleText.hasWorkReplyText(in: self)
        else { return nil }
        return key
    }
}

/// Two or more updates from one chat: a count line that opens in place, with the source chat on a long press.
struct ChatForwardedUpdatesRow: View {
    let messages: [OpenClawChatMessage]
    let source: ChatForwardedSource
    let variant: ChatMarkdownVariant
    @Environment(\.openClawForwardedSession) private var open
    @State private var expanded = false
    private var column = ChatTranscriptIconColumn()

    init(messages: [OpenClawChatMessage], source: ChatForwardedSource, variant: ChatMarkdownVariant) {
        self.messages = messages
        self.source = source
        self.variant = variant
    }

    private var title: Text {
        let count = self.messages.count
        guard let name = self.source.name else {
            return Text(verbatim: String(format: String(localized: "%lld updates"), count))
        }
        var title = AttributedString(String(format: String(localized: "%lld updates from %@"), count, name))
        if let range = title.range(of: name, options: .backwards) {
            title[range].font = OpenClawChatTypography.transcriptBody.weight(.medium)
        }
        return Text(title)
    }

    private var symbol: String {
        let automation = self.messages.first?.forwardedUpdateKey
            .map(OpenClawChatSessionListVisibility.isCronSessionDisplayKey) == true
        return automation ? "clock" : "arrowshape.turn.up.right"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            let label = HStack(alignment: .firstTextBaseline, spacing: self.column.spacing) {
                Image(systemName: self.symbol)
                    .font(OpenClawChatTypography.callout)
                    .frame(width: self.column.width)
                    .accessibilityHidden(true)
                ChatToolRowLabel(disclosure: .degrees(self.expanded ? 90 : 0)) {
                    self.title.lineLimit(1)
                }
            }
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(self.title)
            .accessibilityValue(self.expanded ? Text("Expanded") : Text("Collapsed"))
            .accessibilityAddTraits(.isButton)
            .accessibilityAction { self.expanded.toggle() }
            .accessibilityIdentifier("chat-forwarded-updates")

            if let link = self.source.link, let open {
                label
                    .gesture(LongPressGesture().exclusively(before: TapGesture()).onEnded { gesture in
                        switch gesture {
                        case .first: open(link)
                        case .second: self.expanded.toggle()
                        }
                    })
                    .accessibilityAction(named: Text("Open source chat")) { open(link) }
            } else {
                label.onTapGesture { self.expanded.toggle() }
            }
            if self.expanded {
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(self.messages) { message in
                        ChatMarkdownRenderer(
                            text: ChatMessageVisibleText.visibleText(in: message),
                            context: .assistant,
                            variant: self.variant,
                            typography: .response,
                            textColor: .primary)
                    }
                }
                .padding(.leading, self.column.width + self.column.spacing)
                .overlay(alignment: .leading) {
                    Rectangle()
                        .fill(.tertiary)
                        .frame(width: OpenClawChatTypography.Reading.disclosureRuleWidth)
                        .padding(.leading, self.column.width / 2)
                        .accessibilityHidden(true)
                }
            }
        }
    }
}
#endif
