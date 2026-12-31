import Foundation

public enum ChatTranscriptExporter {
    private static let maxFileStemUTF8Count = 240

    public static func markdown(
        sessionTitle: String?,
        sessionKey: String,
        messages: [OpenClawChatMessage]) -> String
    {
        let title = self.resolvedTitle(sessionTitle: sessionTitle, sessionKey: sessionKey)
        let timestampFormatter = ISO8601DateFormatter()
        timestampFormatter.formatOptions = [.withInternetDateTime]
        timestampFormatter.timeZone = TimeZone(secondsFromGMT: 0)

        var sections = ["# \(title)"]
        for row in ChatTranscriptRow.build(from: messages.map(\.retiringPrivateCommandDisplay)) {
            switch row {
            case let .message(message):
                #if os(iOS)
                if ChatTaskNotice.finishedChildren(in: message) != nil { continue }
                #endif
                guard let body = self.body(for: message) else { continue }
                let timestamp = self.timestamp(message.timestamp, formatter: timestampFormatter)
                let heading = "### \(self.displayRole(message.role)) — \(timestamp)"
                sections.append([heading, body].filter { !$0.isEmpty }.joined(separator: "\n\n"))
            #if os(iOS)
            case .pluginViews, .sentMessages:
                continue
            #endif
            case .completedWork, .delegatedActivity:
                continue
            case let .systemNotice(notice):
                let timestamp = self.timestamp(notice.timestamp, formatter: timestampFormatter)
                sections.append("### System — \(timestamp)\n\n[\(notice.label)] \(notice.body)")
            case let .historyDivider(divider):
                sections.append(self.dividerLine(divider))
            }
        }
        return sections.joined(separator: "\n\n") + "\n"
    }

    public static func filename(sessionTitle: String?, sessionKey: String) -> String {
        let title = sessionTitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let key = sessionKey.trimmingCharacters(in: .whitespacesAndNewlines)
        let stem = self.sanitizedFileStem(title)
            ?? self.sanitizedFileStem(key)
            ?? "chat"
        let boundedStem = self.boundedFileStem(stem)
        return "\(boundedStem.isEmpty ? "chat" : boundedStem).md"
    }

    private static func sanitizedFileStem(_ value: String) -> String? {
        let forbidden = CharacterSet(charactersIn: "/\\:*?\"<>|").union(.controlCharacters)
        let edgeCharacters = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: ".-"))
        let stem = value.components(separatedBy: forbidden)
            .map { segment in
                segment
                    .split(whereSeparator: { $0.isWhitespace })
                    .joined(separator: " ")
                    .trimmingCharacters(in: edgeCharacters)
            }
            .filter { !$0.isEmpty }
            .joined(separator: "-")
        return stem.isEmpty ? nil : stem
    }

    private static func boundedFileStem(_ stem: String) -> String {
        var result = ""
        for character in stem {
            let candidate = result + String(character)
            guard candidate.utf8.count <= self.maxFileStemUTF8Count else { break }
            result = candidate
        }
        return result
    }

    private static func resolvedTitle(sessionTitle: String?, sessionKey: String) -> String {
        let title = sessionTitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !title.isEmpty {
            return title.split(whereSeparator: { $0.isNewline }).joined(separator: " ")
        }
        let key = sessionKey.trimmingCharacters(in: .whitespacesAndNewlines)
        return key.isEmpty ? "Chat" : key.split(whereSeparator: { $0.isNewline }).joined(separator: " ")
    }

    private static func body(for message: OpenClawChatMessage) -> String? {
        let role = message.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard role != "system" else { return nil }
        let attachments = message.content.filter(\.isInlineAttachment)
        let text = ChatMessageVisibleText.visibleText(in: message)
        guard !attachments.isEmpty ||
            (!text.isEmpty && (role == "user" || AssistantTextParser.hasVisibleContent(in: text)))
        else { return nil }
        var parts: [String] = []
        if !text.isEmpty {
            parts.append(text)
        }
        parts.append(contentsOf: attachments.map { attachment in
            let filename = attachment.fileName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if let reason = attachment.attachmentFailureReason {
                return "_[\(filename.isEmpty ? "Attachment" : filename): \(reason)]_"
            }
            return "_[attachment: \(filename.isEmpty ? "Attachment" : filename)]_"
        })
        return parts.joined(separator: "\n\n")
    }

    private static func dividerLine(_ divider: ChatTranscriptRow.HistoryDivider) -> String {
        switch divider.kind {
        case .compaction, .idleCompaction, .projectMove, .modelFallback:
            let text = [divider.label, divider.metric]
                .compactMap(\.self)
                .joined(separator: " · ")
            return "[\(text)]"
        case .reset:
            return "[\(divider.label) — \(divider.description ?? "")]"
        }
    }

    private static func displayRole(_ role: String) -> String {
        let normalized = role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return switch normalized {
        case "user": "User"
        case "assistant": "Assistant"
        default:
            normalized.isEmpty
                ? "Message"
                : normalized.prefix(1).uppercased() + normalized.dropFirst()
        }
    }

    private static func timestamp(_ value: Double?, formatter: ISO8601DateFormatter) -> String {
        guard let value else { return "Unknown time" }
        return formatter.string(from: Date(timeIntervalSince1970: value / 1000))
    }
}

extension OpenClawChatViewModel {
    public func exportTranscriptMarkdown() -> String {
        ChatTranscriptExporter.markdown(
            sessionTitle: self.currentSessionEntry()?.displayName,
            sessionKey: self.sessionKey,
            messages: self.messages)
    }
}
