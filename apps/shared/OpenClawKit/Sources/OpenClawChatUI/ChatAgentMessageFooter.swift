#if os(iOS)
import SwiftUI

extension View {
    @ViewBuilder
    func chatAgentReplyMenu(previewText: String, @ViewBuilder items: () -> some View) -> some View {
        if previewText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            self.chatActionContextMenu(items: items)
                .accessibilityActions(items)
        } else {
            self.chatActionContextMenu(items: items) {
                ChatReplyMenuPreview(text: previewText)
            }
            .accessibilityActions(items)
        }
    }
}

struct ChatReplyMenuPreview: View {
    static let width: CGFloat = 370
    static let maximumLines = 8

    let text: String

    var body: some View {
        Text(Self.attributed(self.text))
            .font(OpenClawChatTypography.body)
            .foregroundStyle(OpenClawChatTheme.assistantText)
            .lineLimit(Self.maximumLines)
            .multilineTextAlignment(.leading)
            .frame(width: Self.width - 32, alignment: .leading)
            .padding(16)
            .background(Color(uiColor: OpenClawChatTheme.canvasUIColor))
    }

    private nonisolated static func prose(_ text: String) -> String {
        var lines: [Substring] = []
        var inFence = false
        for line in text.split(separator: "\n", omittingEmptySubsequences: false) {
            let trimmed = line.drop { $0 == " " }
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                inFence.toggle()
                continue
            }
            guard !inFence else { continue }
            lines.append(trimmed.hasPrefix("#") ? trimmed.drop { $0 == "#" }.drop { $0 == " " } : line)
        }
        let prose = lines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        return prose.isEmpty ? text : prose
    }

    nonisolated static func excerpt(_ text: String) -> String {
        let bytes = text.utf8
        guard bytes.index(bytes.startIndex, offsetBy: 2048, limitedBy: bytes.endIndex) != nil else {
            return ChatReplyQuote.targetText(self.prose(text))
        }
        return self.boundedProse(text)
    }

    private nonisolated static func boundedProse(_ text: String) -> String {
        let limit = ChatReplyQuote.targetTextUTF16Limit
        let whitespace = CharacterSet.whitespacesAndNewlines
        let scalars = text.unicodeScalars
        var cursor = text.startIndex
        var prefix = String()
        var units = 0
        var inFence = false

        while cursor < text.endIndex {
            let line = cursor
            while cursor < text.endIndex, text[cursor] == " " {
                text.formIndex(after: &cursor)
            }
            let start = text[cursor...]
            let fence = start.hasPrefix("```") || start.hasPrefix("~~~")
            if fence { inFence.toggle() }
            let keep = !fence && !inFence
            if keep {
                if start.hasPrefix("#") {
                    while cursor < text.endIndex, text[cursor] == "#" {
                        text.formIndex(after: &cursor)
                    }
                    while cursor < text.endIndex, text[cursor] == " " {
                        text.formIndex(after: &cursor)
                    }
                } else {
                    cursor = line
                }
                if units > 0, units < limit {
                    prefix.append("\n")
                    units += 1
                }
            }

            while cursor < scalars.endIndex {
                let scalar = scalars[cursor]
                let isLineBreak = scalar == "\n" &&
                    (cursor == scalars.startIndex || scalars[scalars.index(before: cursor)] != "\r")
                scalars.formIndex(after: &cursor)
                if isLineBreak { break }
                guard keep else { continue }
                if units == 0, whitespace.contains(scalar) { continue }
                if units < limit {
                    prefix.unicodeScalars.append(scalar)
                    units += scalar.value > 0xFFFF ? 2 : 1
                }
                if units >= limit, !whitespace.contains(scalar) {
                    return ChatReplyQuote.truncateUTF16Safe(prefix, limit: limit)
                }
            }
        }

        return ChatReplyQuote.targetText(prefix.isEmpty ? text : prefix)
    }

    private static func attributed(_ text: String) -> AttributedString {
        let excerpt = self.excerpt(text)
        return (try? AttributedString(
            markdown: excerpt,
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(excerpt)
    }
}
#endif
