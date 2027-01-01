#if os(iOS)
import Foundation
import OpenClawKit
import SwiftUI

struct ChatSentMessage: Hashable {
    let text: String
    let action: String
    let sessionKey: String
    let label: String?
    let hasReply: Bool
    let error: String?
    let runID: String?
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
        let key = "sessionSend.\(self.state(of: sent))"
        return ChatForwardedSource(
            name: name,
            link: OpenClawChatSessionLink.key(sent.sessionKey),
            sentTitle: name.flatMap { ToolOperationCatalog.text(key + "Named", ["name": $0]) }
                ?? ToolOperationCatalog.text(key))
    }

    private func state(of sent: ChatSentMessage) -> String {
        sent.runID.flatMap { self.settledSends[$0] } ?? sent.action
    }

    func error(of sent: ChatSentMessage) -> String? {
        sent.action == "failed" && self.state(of: sent) != "failed" ? nil : sent.error
    }

    func isUnsettled(_ sent: ChatSentMessage) -> Bool {
        guard let runID = sent.runID, self.settledSends[runID] != "sent" else { return false }
        return ["queued", "sent", "failed"].contains(self.state(of: sent))
    }

    func isUnsettled(_ sent: ChatSentMessage, changedKey: String) -> Bool {
        self.isUnsettled(sent) && self.matchesCurrentSessionKey(incoming: changedKey, current: self.targetKey(of: sent))
    }

    private func targetKey(of sent: ChatSentMessage) -> String {
        sent.sessionKey == "main" ? self.selectedAgentMainSessionKey : sent.sessionKey
    }

    func settle(_ sent: ChatSentMessage, sentAt: Double?, access: OpenClawForwardedSessionAccess) async {
        guard self.isUnsettled(sent), let runID = sent.runID,
              let data = await access.readSend(self.targetKey(of: sent), runID),
              let receipt = try? JSONDecoder().decode(ChatSendReceipt.self, from: data),
              let action = receipt.action(runID: runID, sentAt: sentAt), action != self.settledSends[runID]
        else { return }
        self.settledSends[runID] = action
    }
}

struct ChatSendReceipt: Decodable {
    private struct Input: Decodable {
        let runId: String
        let state: String
        let cancelled: Bool?
    }

    private enum CodingKeys: CodingKey {
        case inputReceipts, sessionCreatedAt
    }

    private let inputs: [Input]
    private let createdAt: Double?
    private let isMissing: Bool

    init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        self.inputs = try values.decode([Input].self, forKey: .inputReceipts)
        self.createdAt = try values.decodeIfPresent(Double.self, forKey: .sessionCreatedAt)
        self.isMissing = values.contains(.sessionCreatedAt) && self.createdAt == nil
    }

    func action(runID: String, sentAt: Double?) -> String? {
        if self.isMissing { return "deleted" }
        let latest = self.inputs.first { $0.runId == runID + ":resend" } ?? self.inputs.first { $0.runId == runID }
        if latest?.cancelled == true { return "failed" }
        return switch latest?.state {
        case "consumed": "sent"
        case "pending": "queued"
        case nil where self.createdAt.flatMap { created in sentAt.map { created > $0 } } == true: "deleted"
        default: nil
        }
    }
}

struct ChatSentMessageTitle: View {
    @Environment(\.openClawForwardedSessionAccess) private var access
    @State private var changes: UInt64 = 0
    let viewModel: OpenClawChatViewModel
    let sent: ChatSentMessage
    let sentAt: Double?

    var body: some View {
        ChatForwardedAttributionLine(
            source: self.viewModel.recipient(of: self.sent),
            sharingChanges: self.viewModel.forwardedSharingChanges,
            showsAssistantAvatar: false)
            .onReceive(self.viewModel.sessionChanges) { key in
                if self.viewModel.isUnsettled(self.sent, changedKey: key) { self.changes &+= 1 }
            }
            .task(id: self.access.map { [$0.generation, self.changes] }) {
                guard let access else { return }
                await self.viewModel.settle(self.sent, sentAt: self.sentAt, access: access)
            }
    }
}
#endif
