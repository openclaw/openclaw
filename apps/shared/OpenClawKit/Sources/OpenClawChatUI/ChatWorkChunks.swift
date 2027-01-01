import Foundation
import OpenClawKit

enum ChatWorkPartKind {
    case visible
    case text
    case work
}

struct ChatWorkChunk<Part> {
    let kind: ChatWorkPartKind
    var parts: [Part]
    var isWork: Bool {
        self.kind == .work
    }
}

enum ChatWorkChunks {
    static func project<Part>(
        _ parts: [Part],
        kind: (Part) -> ChatWorkPartKind) -> [ChatWorkChunk<Part>]
    {
        var result: [ChatWorkChunk<Part>] = []
        for part in parts {
            let current = kind(part)
            if current != .visible, result.last?.kind == current {
                result[result.count - 1].parts.append(part)
            } else {
                result.append(ChatWorkChunk(kind: current, parts: [part]))
            }
        }
        return result
    }
}

extension OpenClawChatMessage {
    /// Presentation identity only. Message ID remains the stored action target.
    var presentationID: UUID {
        guard let index = self.presentationBlockIndex else { return self.id }
        var bytes = self.id.uuid
        // A disjoint deterministic block-index namespace, independent of Swift Hasher.
        bytes.0 ^= 0x40
        let value = UInt64(index + 1)
        withUnsafeMutableBytes(of: &bytes) { buffer in
            for offset in 0..<8 {
                buffer[8 + offset] ^= UInt8(truncatingIfNeeded: value >> (offset * 8))
            }
        }
        return UUID(uuid: bytes)
    }

    /// Split at content boundaries, without mutating history or action identity.
    var workPresentationParts: [Self] {
        guard self.role.lowercased() == "assistant",
              !self.isForwardedTurnBoundary, !self.isRealtimeVoiceTranscript,
              self.content.count > 1,
              self.content.contains(where: \.isWorkContent),
              let lastVisible = self.content.lastIndex(where: { $0.isVisibleWorkBoundary(role: self.role) })
        else { return [self] }

        func visibleText(_ block: OpenClawChatMessageContent) -> String? {
            ChatMessageVisibleText.isVisibleContentType(block.type, role: self.role) ? block.text : nil
        }
        let text = self.content.compactMap(visibleText).joined(separator: "\n")
        guard !AssistantTextParser.segments(from: text).contains(where: { $0.kind == .thinking })
        else { return [self] }
        let parts = self.content.indices.filter { index in
            let block = self.content[index]
            return block.isWorkContent || block.isVisibleWorkBoundary(role: self.role)
        }
        if parts.count != self.content.count {
            let filteredText = parts.compactMap { visibleText(self.content[$0]) }.joined(separator: "\n")
            guard filteredText.trimmingCharacters(in: .whitespacesAndNewlines) ==
                text.trimmingCharacters(in: .whitespacesAndNewlines)
            else { return [self] }
        }
        let chunks = ChatWorkChunks.project(parts) { index in
            let block = self.content[index]
            if block.isWorkContent { return .work }
            return ChatMessageVisibleText.isVisibleContentType(block.type, role: self.role) ? .text : .visible
        }
        if chunks.count(where: { !$0.isWork }) > 1,
           text.range(
               of: #"[`*_~\[\]<>\\$|#:]|(?:^|\n)(?: {4}|\t|\s*(?:[-+=]|\d+[.)]\s))"#,
               options: .regularExpression) != nil
        { return [self] }
        let completedReply = self.isCompletedReply
        let recordedToolResults = self.content.filter(\.isToolResult)
        #if os(iOS)
        let progressCalls = Set(self.content.lazy.filter {
            $0.isToolCall && ToolDisplayRegistry.isProgressUpdate(name: $0.name, args: $0.arguments)
        }.compactMap(\.id))
        #endif
        return chunks.compactMap { chunk in
            var part = self
            part.content = chunk.parts.map { self.content[$0] }
            #if os(iOS)
            // Without its call, a dispatcher's result no longer says it answers a progress update.
            if !progressCalls.isEmpty {
                let calls = Set(part.content.lazy.filter(\.isToolCall).compactMap(\.id))
                part.content.removeAll { block in
                    block.isToolResult && block.id.map { progressCalls.contains($0) && !calls.contains($0) } == true
                }
                if part.content.isEmpty { return nil }
            }
            #endif
            part.presentationBlockIndex = chunk.parts.first
            part.presentationCompletedReply = completedReply
            part.presentationRecordedToolResults = recordedToolResults
            part.presentationOwnsFooter = chunk.parts.contains(lastVisible)
            if chunk.isWork, let activity = self.activity {
                let calls = Set(part.content.compactMap(\.id))
                part.activity = activity.filter { calls.contains($0.toolCallId ?? "") }
            } else {
                part.activity = nil
            }
            return part
        }
    }
}

extension OpenClawChatMessageContent {
    var isWorkContent: Bool {
        self.isToolCall || self.isToolResult || ["thinking", "redacted_thinking"]
            .contains(self.type?.lowercased() ?? "")
    }

    fileprivate func isVisibleWorkBoundary(role: String) -> Bool {
        #if os(iOS)
        if self.displayName != nil { return true }
        #endif
        if self.isInlineAttachment || self.preview?.isInlinePreview == true ||
            (role.lowercased() == "assistant" && self.pluginRecommendation != nil) { return true }
        guard !self.isWorkContent,
              ChatMessageVisibleText.isVisibleContentType(self.type, role: role) else { return false }
        let message = OpenClawChatMessage(role: role, content: [self], timestamp: nil)
        return ChatMessageVisibleText.hasVisibleText(in: message)
    }
}
