#if os(iOS)
import Foundation
import OpenClawKit

struct ChatSentMessage: Hashable {
    let text: String
    let action: String
    let sessionKey: String
    let label: String?
    let hasReply: Bool
    let uncertainty: String?
}

extension ChatTranscriptRow {
    struct SentMessages: Hashable {
        struct Item: Hashable, Identifiable {
            let sent: ChatSentMessage
            let message: OpenClawChatMessage

            var id: UUID {
                self.message.id
            }
        }

        let id: UUID
        let timestamp: Double?
        let runID: String?
        let items: [Item]

        init?(_ message: OpenClawChatMessage, seen: inout Set<String>) {
            guard message.recordsSessionSend else { return nil }
            var items: [Item] = []
            for call in ChatToolActivity.recordedItems(message: message) {
                guard let sent = call.sentMessage,
                      seen.insert("\(message.workRunID ?? message.id.uuidString):\(call.id)").inserted
                else { continue }
                items.append(Item(sent: sent, message: OpenClawChatMessage(
                    id: Self.id(message.id, item: UInt8(truncatingIfNeeded: items.count + 1)),
                    role: "assistant",
                    content: [OpenClawChatMessageContent(
                        type: "text", text: sent.text, mimeType: nil, fileName: nil, content: nil)],
                    timestamp: message.timestamp)))
            }
            guard !items.isEmpty else { return nil }
            self.id = Self.id(message.id, item: 0)
            self.timestamp = message.timestamp
            self.runID = message.workRunID
            self.items = items
        }

        private static func id(_ source: UUID, item: UInt8) -> UUID {
            var bytes = source.uuid
            bytes.2 ^= 0x40
            bytes.1 ^= item
            return UUID(uuid: bytes)
        }
    }
}

extension OpenClawChatViewModel {
    func recipient(of sent: ChatSentMessage) -> ChatForwardedSource {
        let name = sent.label ?? self.addressedChatName(for: sent.sessionKey)
        var key = "sessionSend.\(sent.action)"
        if name != nil { key += "Named" }
        return ChatForwardedSource(
            name: name,
            link: OpenClawChatSessionLink.key(sent.sessionKey),
            sentTitle: ToolOperationCatalog.text(key, ["name": name ?? ""]))
    }
}
#endif
