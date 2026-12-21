#if os(iOS)
import Foundation

/// Positions belong to the transcript's content array, not to its filtered gallery.
enum ChatAssistantMediaContent {
    case plugin(id: String, name: String)
    case text(String)
    case attachments(Range<Int>)

    static func ordered(
        in message: OpenClawChatMessage, text: String, includeThinking: Bool) -> [Self]
    {
        var parts: [Self] = []
        let content = message.content
        var index = content.startIndex
        while index < content.endIndex {
            let start = index
            let block = content[start]
            index += 1
            if let plugin = block.pluginRecommendation {
                parts.append(.plugin(id: plugin.id, name: plugin.name))
            } else if block.isInlineAttachment {
                if block.mediaKind == .image {
                    while index < content.endIndex, content[index].isInlineAttachment,
                          content[index].mediaKind == .image
                    {
                        index += 1
                    }
                }
                parts.append(.attachments(start..<index))
            } else {
                while index < content.endIndex, !content[index].isInlineAttachment,
                      content[index].pluginRecommendation == nil
                {
                    index += 1
                }
                var fragment = message
                fragment.content = Array(content[start..<index])
                fragment.presentationOwnsFooter = false
                let prose = ChatMessageVisibleText.displayText(in: fragment, includeThinking: includeThinking)
                if !prose.isEmpty { parts.append(.text(prose)) }
            }
        }

        // A reasoning or runtime-context envelope can open before an image and close after it.
        // Never expose its continuation by interpreting the fragments independently. Also retain
        // a message-level error fallback that has no corresponding text block.
        let prose = parts.compactMap { part -> String? in
            guard case let .text(value) = part else { return nil }
            return value
        }
        func sameWords(_ lhs: String, _ rhs: String) -> Bool {
            lhs == rhs || lhs.split(whereSeparator: \.isWhitespace) == rhs.split(whereSeparator: \.isWhitespace)
        }
        let showsSameProse = sameWords(prose.joined(separator: "\n"), text)
        let hasTags = AssistantTextParser.nextTag(in: text, from: text.startIndex) != nil
        if !showsSameProse || (hasTags && !sameWords(
            prose.flatMap { AssistantTextParser.visibleSegments(from: $0).map(\.text) }.joined(separator: "\n"),
            AssistantTextParser.visibleSegments(from: text).map(\.text).joined(separator: "\n")))
        {
            return (text.isEmpty ? [] : [.text(text)]) + parts.filter { part in
                if case .text = part { return false }
                return true
            }
        }
        return parts
    }
}
#endif
