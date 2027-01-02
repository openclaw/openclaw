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

struct ChatSettledSend: Equatable {
    var action: String?
    var canResend = false
    var profileID: String?
}

extension OpenClawChatViewModel {
    func recipient(of sent: ChatSentMessage) -> ChatForwardedSource {
        let name = sent.label ?? self.addressedChatName(for: sent.sessionKey)
        let state = self.state(of: sent)
        let key = "sessionSend.\(state)"
        return ChatForwardedSource(
            name: name,
            link: state == "deleted" ? nil : OpenClawChatSessionLink.key(sent.sessionKey),
            sentTitle: name.flatMap { ToolOperationCatalog.text(key + "Named", ["name": $0]) }
                ?? ToolOperationCatalog.text(key))
    }

    private func state(of sent: ChatSentMessage) -> String {
        sent.runID.flatMap { self.settledSends[$0]?.action } ?? sent.action
    }

    func error(of sent: ChatSentMessage) -> String? {
        sent.action == "failed" && self.state(of: sent) != "failed" ? nil : sent.error
    }

    func isUnsettled(_ sent: ChatSentMessage) -> Bool {
        guard let runID = sent.runID, self.settledSends[runID]?.action != "sent" else { return false }
        return ["queued", "sent", "failed"].contains(self.state(of: sent))
    }

    func isUnsettled(_ sent: ChatSentMessage, changedKey: String) -> Bool {
        self.isUnsettled(sent) && self.matchesCurrentSessionKey(incoming: changedKey, current: self.targetKey(of: sent))
    }

    private func targetKey(of sent: ChatSentMessage) -> String {
        sent.sessionKey == "main" ? self.selectedAgentMainSessionKey : sent.sessionKey
    }

    @discardableResult
    func settle(
        _ sent: ChatSentMessage,
        sentAt: Double?,
        access: OpenClawForwardedSessionAccess) async -> ChatSendReceipt?
    {
        guard self.isUnsettled(sent), let runID = sent.runID,
              let data = await access.readSend(self.targetKey(of: sent), runID),
              let receipt = try? JSONDecoder().decode(ChatSendReceipt.self, from: data)
        else { return nil }
        let profileID = self.displayProfileID()
        let previous = self.settledSends[runID]
        var settled = ChatSettledSend(
            action: receipt.action(runID: runID, sentAt: sentAt) ?? previous?.action,
            profileID: previous == nil ? profileID : previous?.profileID)
        if (settled.action ?? sent.action) == "failed", !receipt.isResent(runID: runID), sent.isPlainText,
           settled.profileID == profileID, let resender = access.resender
        {
            let isAllowed = await resender.isAllowed()
            settled.canResend = receipt.sessionID != nil && isAllowed
        }
        if settled != self.settledSends[runID] { self.settledSends[runID] = settled }
        return receipt
    }

    func canResend(_ sent: ChatSentMessage) -> Bool {
        guard let runID = sent.runID, !self.resendingRuns.contains(runID) else { return false }
        return self.state(of: sent) == "failed" && self.settledSends[runID]?.canResend == true
    }

    func resend(_ sent: ChatSentMessage, sentAt: Double?, access: OpenClawForwardedSessionAccess) async {
        guard let runID = sent.runID, let resender = access.resender, self.canResend(sent) else { return }
        self.resendingRuns.insert(runID)
        defer { self.resendingRuns.remove(runID) }
        let receipt = await self.settle(sent, sentAt: sentAt, access: access)
        guard self.state(of: sent) == "failed", receipt?.isResent(runID: runID) != true else { return }
        guard let sessionID = receipt?.sessionID else {
            self.settledSends[runID]?.canResend = true
            self.errorText = ToolOperationCatalog.text("sessionSend.sendAgainUnchecked")
            return
        }
        guard self.settledSends[runID]?.canResend == true else { return }
        do {
            try await resender.send(.init(
                sessionKey: self.targetKey(of: sent),
                sessionID: sessionID,
                text: sent.text,
                runID: runID + ":resend"))
            self.settledSends[runID]?.action = "queued"
            await self.settle(sent, sentAt: sentAt, access: access)
        } catch {
            let receipt = await self.settle(sent, sentAt: sentAt, access: access)
            guard self.state(of: sent) == "failed" else { return }
            if (error as? GatewayResponseError)?.message.contains("is archived") == true {
                self.errorText = String(localized: "That chat is archived. Restore it, then send again.")
                return
            }
            self.errorText = receipt == nil && !(error is GatewayResponseError)
                ? ToolOperationCatalog.text("sessionSend.sendAgainUnchecked")
                : String(localized: "Couldn’t send the message. Try again.")
        }
    }
}

extension ChatSentMessage {
    fileprivate var isPlainText: Bool {
        self.text.first { !$0.isWhitespace }.map { $0 != "/" && $0 != "!" } == true
    }
}

struct ChatSendReceipt: Decodable {
    private struct Input: Decodable {
        let runId: String
        let state: String
        let cancelled: Bool?
    }

    private enum CodingKeys: CodingKey {
        case inputReceipts, sessionCreatedAt, sessionId
    }

    private let inputs: [Input]
    private let createdAt: Double?
    private let isMissing: Bool
    let sessionID: String?

    init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        self.inputs = try values.decode([Input].self, forKey: .inputReceipts)
        self.createdAt = try values.decodeIfPresent(Double.self, forKey: .sessionCreatedAt)
        self.isMissing = values.contains(.sessionCreatedAt) && self.createdAt == nil
        self.sessionID = try values.decodeIfPresent(String.self, forKey: .sessionId)
    }

    func isResent(runID: String) -> Bool {
        self.inputs.contains { $0.runId == runID + ":resend" }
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
            sharingChanges: self.viewModel.forwardedSharingChanges)
            .onReceive(self.viewModel.sessionChanges) { key in
                if self.viewModel.isUnsettled(self.sent, changedKey: key) { self.changes &+= 1 }
            }
            .task(id: self.access.map { [$0.generation, self.changes] }) {
                guard let access else { return }
                await self.viewModel.settle(self.sent, sentAt: self.sentAt, access: access)
            }
    }
}

struct ChatSendAgainButton: View {
    @Environment(\.openClawForwardedSessionAccess) private var access
    let viewModel: OpenClawChatViewModel
    let sent: ChatSentMessage
    let sentAt: Double?

    var body: some View {
        if let access, self.viewModel.canResend(self.sent), let title = ToolOperationCatalog.text(
            "sessionSend.sendAgain")
        {
            Button {
                Task { await self.viewModel.resend(self.sent, sentAt: self.sentAt, access: access) }
            } label: {
                Text(verbatim: title)
                    .font(OpenClawChatTypography.footnoteSemiBold)
                    .foregroundStyle(OpenClawChatTheme.assistantText)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                    .padding(.vertical, -10)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(verbatim: self.viewModel.recipient(of: self.sent).name
                    .flatMap { ToolOperationCatalog.text("sessionSend.sendAgainNamed", ["name": $0]) } ?? title))
            .accessibilityIdentifier("chat-send-again")
        }
    }
}
#endif
