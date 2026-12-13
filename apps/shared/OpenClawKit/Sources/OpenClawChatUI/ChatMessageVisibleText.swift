import Foundation

extension OpenClawChatDisplayOptions {
    func isMessageVisible(_ message: OpenClawChatMessage, activeRunIDs: Set<String>) -> Bool {
        if let shown = self.presetVisibility(of: message, activeRunIDs: activeRunIDs) { return shown }
        let primaryText = ChatMessageVisibleText.displayText(
            in: message,
            includeThinking: self.contains(.reasoning))
        if message.hasRecommendation || message.content.contains(where: \.isInlineAttachment) {
            return true
        }

        if message.isToolResult {
            return self.contains(.toolActivity) && message.hasDisplayableToolActivity
        }

        if !primaryText.isEmpty {
            if message.role.lowercased() == "user" {
                return true
            }
            if AssistantTextParser.hasVisibleContent(
                in: primaryText,
                includeThinking: self.contains(.reasoning))
            {
                return true
            }
        }

        return self.contains(.toolActivity) && message.hasDisplayableToolActivity
    }
}

/// Plain-text projection of a transcript message: exactly what the reader sees
/// in the bubble, with tool traces and non-text blocks removed. Shared by the
/// transcript exporter and the Listen action so exported and spoken text
/// always match the visible transcript.
public enum ChatMessageVisibleText {
    static func isVisibleContentType(_ type: String?, role: String) -> Bool {
        let kind = type?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        if kind.isEmpty || kind == "text" {
            return true
        }
        let normalizedRole = role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if kind == "input_text" {
            return normalizedRole == "user" || normalizedRole == "assistant"
        }
        return normalizedRole == "assistant" && kind == "output_text"
    }

    static func copyText(in message: OpenClawChatMessage) -> String {
        let role = message.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return role == "assistant" ? self.visibleText(in: message) : self.displayText(
            in: message,
            includeThinking: false)
    }

    public static func visibleText(in message: OpenClawChatMessage) -> String {
        let text = self.displayText(in: message, includeThinking: false)
        let role = message.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard role != "user" else { return text }
        return AssistantTextParser.visibleSegments(from: text)
            .map(\.text)
            .joined(separator: "\n\n")
    }

    static func hasVisibleText(in message: OpenClawChatMessage) -> Bool {
        !self.visibleText(in: message)
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .isEmpty
    }

    /// Classify a plain reply without building the text that rendering and export need.
    static func hasWorkReplyText(in message: OpenClawChatMessage) -> Bool {
        if message.errorMessage == nil, let single = self.singleVisibleReplyBlock(in: message),
           !ChatInternalContext.mayContainProtectedContext(single), !single.contains("<")
        {
            return single.rangeOfCharacter(from: CharacterSet.whitespacesAndNewlines.inverted) != nil
        }
        return self.hasVisibleText(in: message)
    }

    private static func singleVisibleReplyBlock(in message: OpenClawChatMessage) -> String? {
        var result: String?
        for part in message.content {
            guard Self.isVisibleContentType(part.type?.lowercased(), role: message.role), let text = part.text else {
                continue
            }
            if result != nil { return nil }
            result = text
        }
        return result
    }

    static func displayText(in message: OpenClawChatMessage, includeThinking: Bool) -> String {
        #if os(macOS)
        // Shared content stays unchanged for mobile and channel clients.
        if let summary = message.desktopFailureSummary { return summary }
        #endif
        let isAssistant = message.role.trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased() == "assistant"
        let parts = message.content.compactMap { content -> String? in
            let kind = content.type?.lowercased() ?? ""
            if self.isVisibleContentType(kind, role: message.role) {
                return content.text
            }
            guard
                includeThinking,
                isAssistant,
                kind == "thinking",
                let thinking = content.thinking,
                !thinking.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            else {
                return nil
            }
            return "<think>\n\(thinking)\n</think>"
        }
        return ChatInternalContext.strip(OpenClawChatMessage.displayText(
            contentText: parts.joined(separator: "\n"),
            role: message.role,
            stopReason: message.presentationOwnsFooter ? message.stopReason : nil,
            errorMessage: message.presentationOwnsFooter ? message.errorMessage : nil))
    }
}
