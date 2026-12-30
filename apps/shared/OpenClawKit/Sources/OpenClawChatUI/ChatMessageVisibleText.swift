import Foundation

extension OpenClawChatDisplayOptions {
    func isMessageVisible(_ message: OpenClawChatMessage, activeRunIDs: Set<String>) -> Bool {
        #if os(iOS)
        if ChatRunFailure.Attempt(message) != nil { return false }
        if message.createdAutomations != nil { return true }
        if message.isInterruptedReply, message.presentationOwnsFooter { return true }
        #endif
        // The answer this device is writing has its row before it has text.
        if message.presentationOnDeviceTurnID != nil { return true }
        if let shown = self.presetVisibility(of: message, activeRunIDs: activeRunIDs) { return shown }
        #if os(iOS)
        if message.role == "assistant", message.content.contains(where: { $0.displayName != nil }) { return true }
        #endif
        if message.hasRecommendation || message.content.contains(where: \.isInlineAttachment) {
            return true
        }

        if message.isToolResult {
            return self.contains(.toolActivity) && message.hasDisplayableToolActivity
        }

        if ChatMessageVisibleText.hasVisibleText(
            in: message, includeThinking: self.contains(.reasoning), isUser: message.role.lowercased() == "user")
        {
            return true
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
        let role = message.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return self.hasVisibleText(in: message, includeThinking: false, isUser: role == "user")
    }

    #if os(iOS)
    static func hasReasoning(in message: OpenClawChatMessage) -> Bool {
        message.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "assistant" &&
            AssistantTextParser.segments(from: self.displayText(in: message, includeThinking: true))
            .contains { $0.kind == .thinking }
    }
    #endif

    fileprivate static func hasVisibleText(
        in message: OpenClawChatMessage,
        includeThinking: Bool,
        isUser: Bool) -> Bool
    {
        // Later tags cannot hide text already visible on the first line. Let the
        // full projection handle tags, delivery envelopes, errors and runtime headers.
        if message.role == "assistant" || message.role == "user",
           let block = message.content.first, block.type == "text", let text = block.text,
           let start = text.unicodeScalars.firstIndex(where: { !CharacterSet.whitespacesAndNewlines.contains($0) })
        {
            let first = text.unicodeScalars[start]
            if first != "<", first != "≮", first != "[", first != "\u{E200}",
               !text[start...].hasPrefix(ChatInternalContext.header)
            {
                return true
            }
        }
        let text = self.displayText(in: message, includeThinking: includeThinking)
        return isUser ? !text.isEmpty : AssistantTextParser.hasVisibleContent(
            in: text,
            includeThinking: includeThinking)
    }

    static func displayText(in message: OpenClawChatMessage, includeThinking: Bool) -> String {
        #if os(macOS)
        // Shared content stays unchanged for mobile and channel clients.
        if let summary = message.desktopFailureSummary { return summary }
        #endif
        if message.isOversizedPlaceholder {
            return String(localized: "This message is too large to display here.")
        }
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
