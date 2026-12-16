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

/// Two or more updates from one chat under one source line. Each update keeps its own rule and
/// opening lines while collapsed and its full text once opened. The source chat opens on a long press.
struct ChatForwardedUpdatesRow: View {
    static let previewLimit = 3
    static let previewLines = 2
    static let updateSpacing: CGFloat = 12

    let messages: [OpenClawChatMessage]
    let source: ChatForwardedSource
    let variant: ChatMarkdownVariant
    @Environment(\.openClawForwardedSession) private var open
    @Environment(\.openClawReadingPosition) private var readingPosition
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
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
        .modifier(ChatForwardedUpdatesActions(toggle: self.toggleAction, open: self.openSource))
    }

    /// Same transaction as the transcript's other disclosures: the List row resizes with the state, the
    /// rows below slide, and the reading position holds the source line still.
    private func toggle() {
        let animation: Animation = self.reduceMotion ? .easeInOut(duration: 0.2) : .snappy(duration: 0.25)
        let readingPosition = self.readingPosition
        readingPosition?.disclosureWillToggle()
        ChatScrollSignpost.disclosureToggle(animation) {
            self.expanded.toggle()
        } completion: {
            readingPosition?.disclosureDidSettle()
        }
    }

    private var toggleAction: (() -> Void)? {
        guard self.canExpand else { return nil }
        return { self.toggle() }
    }

    private var shown: ArraySlice<OpenClawChatMessage> {
        self.expanded ? self.messages[...] : self.previews
    }

    private var openSource: (() -> Void)? {
        guard let link = self.source.link, let open else { return nil }
        return { open(link) }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            self.header
                .contentShape(Rectangle())
                .modifier(ChatForwardedUpdatesGesture(
                    toggle: self.toggleAction,
                    open: self.openSource))
            if self.expanded {
                self.updates
            } else {
                // Collapsed, the previews belong to the control; opened, the text keeps its own interactions.
                self.updates
                    .contentShape(Rectangle())
                    .modifier(ChatForwardedUpdatesGesture(
                        toggle: self.toggleAction,
                        open: self.openSource))
            }
        }
    }

    private var updates: some View {
        VStack(alignment: .leading, spacing: Self.updateSpacing) {
            ForEach(self.shown) { message in
                let preview = Self.preview(of: message)
                Group {
                    // Plain text keeps one view in both states, so opening only lifts its line limit and the
                    // text grows in place; Markdown blocks the preview flattens open in the full renderer.
                    if self.expanded, !preview.isComplete {
                        ChatMarkdownRenderer(
                            text: ChatMessageVisibleText.visibleText(in: message),
                            context: .assistant,
                            variant: self.variant,
                            typography: .response,
                            textColor: .primary)
                    } else {
                        ChatForwardedPreviewLine(
                            text: preview.text,
                            lineLimit: self.expanded ? nil : Self.previewLines)
                        { isClipped in
                            self.report(message.id, clipped: isClipped)
                        }
                    }
                }
                .modifier(ChatForwardedUpdateRule(column: self.column))
            }
        }
    }

    private func report(_ id: UUID, clipped: Bool) {
        if clipped {
            self.clipped.insert(id)
        } else {
            self.clipped.remove(id)
        }
    }
}

/// Each update sits on its own rule, so neighbours read as separate messages.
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
    let lineLimit: Int?
    let report: (Bool) -> Void
    @State private var shown: CGFloat = 0
    @State private var full: CGFloat = 0

    var body: some View {
        Text(self.text)
            .font(OpenClawChatTypography.transcriptBody)
            .foregroundStyle(.primary)
            .lineLimit(self.lineLimit)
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
            .onChange(of: self.full > self.shown + 1) { _, clipped in
                // Only the collapsed limit decides whether opening reveals anything.
                if self.lineLimit != nil { self.report(clipped) }
            }
    }
}

private struct ChatForwardedUpdatesGesture: ViewModifier {
    let toggle: (() -> Void)?
    let open: (() -> Void)?

    func body(content: Content) -> some View {
        if let open {
            content.gesture(LongPressGesture().exclusively(before: TapGesture()).onEnded { gesture in
                switch gesture {
                case .first: open()
                case .second: self.toggle?()
                }
            })
        } else if let toggle {
            content.onTapGesture(perform: toggle)
        } else {
            content
        }
    }
}

private struct ChatForwardedUpdatesActions: ViewModifier {
    let toggle: (() -> Void)?
    let open: (() -> Void)?

    func body(content: Content) -> some View {
        switch (self.toggle, self.open) {
        case let (toggle?, open?):
            content
                .accessibilityAction { toggle() }
                .accessibilityAction(named: Text("Open source chat")) { open() }
        case let (toggle?, nil):
            content.accessibilityAction { toggle() }
        case let (nil, open?):
            content.accessibilityAction(named: Text("Open source chat")) { open() }
        case (nil, nil):
            content
        }
    }
}
#endif
