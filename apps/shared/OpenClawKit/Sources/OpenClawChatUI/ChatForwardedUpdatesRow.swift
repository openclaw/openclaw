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

/// Two or more updates from one chat under one source line. Collapsed, each update keeps its own
/// one-line preview; opened, each shows in full. The source chat opens on a long press.
struct ChatForwardedUpdatesRow: View {
    static let previewLimit = 3

    let messages: [OpenClawChatMessage]
    let source: ChatForwardedSource
    let variant: ChatMarkdownVariant
    @Environment(\.openClawForwardedSession) private var open
    @State private var expanded = false
    @State private var clipped: Set<UUID> = []
    private var column = ChatTranscriptIconColumn()

    init(messages: [OpenClawChatMessage], source: ChatForwardedSource, variant: ChatMarkdownVariant) {
        self.messages = messages
        self.source = source
        self.variant = variant
    }

    static func preview(of message: OpenClawChatMessage) -> (text: AttributedString, isComplete: Bool) {
        let visible = ChatMessageVisibleText.visibleText(in: message).trimmingCharacters(in: .whitespacesAndNewlines)
        let line = ChatReplyMenuPreview.excerpt(visible)
            .split(whereSeparator: \.isNewline)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
            .joined(separator: " ")
        let text = (try? AttributedString(
            markdown: line,
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(line)
        return (text, line == visible)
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

    private var previews: ArraySlice<OpenClawChatMessage> {
        self.messages.prefix(Self.previewLimit)
    }

    /// Opening only matters when the collapsed previews leave something out.
    private var canExpand: Bool {
        self.messages.count > Self.previewLimit || !self.clipped.isEmpty ||
            self.previews.contains { !Self.preview(of: $0).isComplete }
    }

    private var disclosureValue: Text {
        guard self.canExpand else { return Text(verbatim: "") }
        return self.expanded ? Text("Expanded") : Text("Collapsed")
    }

    private var header: some View {
        HStack(alignment: .firstTextBaseline, spacing: self.column.spacing) {
            Image(systemName: self.symbol)
                .font(OpenClawChatTypography.callout)
                .frame(width: self.column.width)
                .accessibilityHidden(true)
            ChatToolRowLabel(disclosure: self.canExpand ? .degrees(self.expanded ? 90 : 0) : nil) {
                self.title.lineLimit(1)
            }
        }
        .foregroundStyle(.secondary)
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(self.title)
        .accessibilityValue(self.disclosureValue)
        .accessibilityAddTraits(self.canExpand ? .isButton : [])
        .accessibilityIdentifier("chat-forwarded-updates")
        .modifier(ChatForwardedUpdatesActions(
            canExpand: self.canExpand,
            expanded: self.$expanded,
            open: self.openSource))
    }

    private var openSource: (() -> Void)? {
        guard let link = self.source.link, let open else { return nil }
        return { open(link) }
    }

    private var collapsed: some View {
        VStack(alignment: .leading, spacing: 0) {
            self.header
            VStack(alignment: .leading, spacing: 6) {
                ForEach(self.previews) { message in
                    ChatForwardedPreviewLine(text: Self.preview(of: message).text) { isClipped in
                        if isClipped { self.clipped.insert(message.id) } else { self.clipped.remove(message.id) }
                    }
                    .modifier(ChatForwardedUpdateRule(column: self.column))
                }
            }
        }
        .contentShape(Rectangle())
        .modifier(ChatForwardedUpdatesGesture(
            canExpand: self.canExpand,
            expanded: self.$expanded,
            open: self.openSource))
    }

    var body: some View {
        if self.expanded {
            VStack(alignment: .leading, spacing: 0) {
                self.header
                    .contentShape(Rectangle())
                    .modifier(ChatForwardedUpdatesGesture(
                        canExpand: true, expanded: self.$expanded, open: self.openSource))
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(self.messages) { message in
                        ChatMarkdownRenderer(
                            text: ChatMessageVisibleText.visibleText(in: message),
                            context: .assistant,
                            variant: self.variant,
                            typography: .response,
                            textColor: .primary)
                            .modifier(ChatForwardedUpdateRule(column: self.column))
                    }
                }
            }
        } else {
            self.collapsed
        }
    }
}

/// Each update sits on its own short rule, so neighbours read as separate messages.
private struct ChatForwardedUpdateRule: ViewModifier {
    let column: ChatTranscriptIconColumn

    func body(content: Content) -> some View {
        content
            .padding(.leading, self.column.width + self.column.spacing)
            .overlay(alignment: .leading) {
                Rectangle()
                    .fill(.tertiary)
                    .frame(width: OpenClawChatTypography.Reading.disclosureRuleWidth)
                    .padding(.leading, self.column.width / 2)
                    .padding(.vertical, 2)
                    .accessibilityHidden(true)
            }
    }
}

private struct ChatForwardedPreviewLine: View {
    let text: AttributedString
    let report: (Bool) -> Void
    @State private var shown: CGFloat = 0
    @State private var full: CGFloat = 0

    var body: some View {
        Text(self.text)
            .font(OpenClawChatTypography.transcriptBody)
            .foregroundStyle(.primary)
            .lineLimit(1)
            .truncationMode(.tail)
            .frame(maxWidth: .infinity, alignment: .leading)
            .onGeometryChange(for: CGFloat.self, of: \.size.height) { self.shown = $0 }
            .background(alignment: .topLeading) {
                Text(self.text)
                    .font(OpenClawChatTypography.transcriptBody)
                    .fixedSize(horizontal: false, vertical: true)
                    .hidden()
                    .onGeometryChange(for: CGFloat.self, of: \.size.height) { self.full = $0 }
            }
            .onChange(of: self.full > self.shown + 1) { _, clipped in self.report(clipped) }
    }
}

private struct ChatForwardedUpdatesGesture: ViewModifier {
    let canExpand: Bool
    @Binding var expanded: Bool
    let open: (() -> Void)?

    func body(content: Content) -> some View {
        if let open {
            content.gesture(LongPressGesture().exclusively(before: TapGesture()).onEnded { gesture in
                switch gesture {
                case .first: open()
                case .second: if self.canExpand { self.expanded.toggle() }
                }
            })
        } else if self.canExpand {
            content.onTapGesture { self.expanded.toggle() }
        } else {
            content
        }
    }
}

private struct ChatForwardedUpdatesActions: ViewModifier {
    let canExpand: Bool
    @Binding var expanded: Bool
    let open: (() -> Void)?

    func body(content: Content) -> some View {
        switch (self.canExpand, self.open) {
        case let (true, open?):
            content
                .accessibilityAction { self.expanded.toggle() }
                .accessibilityAction(named: Text("Open source chat")) { open() }
        case (true, nil):
            content.accessibilityAction { self.expanded.toggle() }
        case let (false, open?):
            content.accessibilityAction(named: Text("Open source chat")) { open() }
        case (false, nil):
            content
        }
    }
}
#endif
