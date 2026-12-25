import CryptoKit
import Foundation
import OpenClawKit

/// Owns the one canonical interpretation of projected chat rows shared by Watch
/// previews and run-correlated voice replies.
public enum OpenClawChatHistoryPresentation {
    private static let previewItemLimit = 5

    private struct MessageEntry {
        let message: OpenClawChatMessage
        let text: String
        let isMessageToolMirror: Bool

        init(_ message: OpenClawChatMessage, source: OpenClawKit.AnyCodable) {
            self.message = message
            self.text = ChatMessageVisibleText.visibleText(in: message)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            self.isMessageToolMirror = source.dictionaryValue?["openclawMessageToolMirror"]?.dictionaryValue != nil
        }
    }

    /// Only callers retaining the submitted text and time may match legacy user rows.
    /// Realtime callers without them require recorded run or input-consumption ownership.
    public nonisolated static func replyText(
        from rawMessages: [OpenClawKit.AnyCodable],
        runID: String,
        submittedText: String? = nil,
        submittedAtMs: Int64? = nil,
        inputConsumptions: [OpenClawChatHistoryPayload.InputConsumption]? = nil) -> String?
    {
        self.replyEntry(
            from: rawMessages,
            runID: runID,
            submittedText: submittedText,
            submittedAtMs: submittedAtMs,
            inputConsumptions: inputConsumptions,
            isTerminal: self.isTerminalAssistant)?.text
    }

    public nonisolated static func completedReply(
        from rawMessages: [OpenClawKit.AnyCodable],
        runID: String,
        inputConsumptions: [OpenClawChatHistoryPayload.InputConsumption]?) -> OpenClawChatMessage?
    {
        self.replyEntry(
            from: rawMessages,
            runID: runID,
            inputConsumptions: inputConsumptions,
            isTerminal: { $0.message.isCompletedReply && !$0.text.isEmpty })?.message
    }

    private nonisolated static func replyEntry(
        from rawMessages: [OpenClawKit.AnyCodable],
        runID: String,
        submittedText: String? = nil,
        submittedAtMs: Int64? = nil,
        inputConsumptions: [OpenClawChatHistoryPayload.InputConsumption]?,
        isTerminal: (MessageEntry) -> Bool) -> MessageEntry?
    {
        let consumedEventID = inputConsumptions?.first { $0.runId == runID }?.consumedByEventId
        let userKey = "\(runID):user"
        var followingReply: MessageEntry?
        var fallback: MessageEntry?
        var foundUser = false
        var legacyMatches = 0

        for raw in rawMessages.reversed() {
            guard let source = self.decodeMessage(raw) else { continue }
            for message in source.ingestedMessages.reversed() {
                let direct = (message.transcriptRunID ?? message.idempotencyKey ?? message.streamFallback?.runId) ==
                    runID
                guard !foundUser || direct else { continue }
                if message.role.lowercased() == "user" {
                    guard !foundUser else { continue }
                    let matched = consumedEventID.map { message.transcriptMessageID == $0 }
                        ?? (message.idempotencyKey == userKey)
                    if matched {
                        foundUser = true
                        fallback = followingReply
                    } else if inputConsumptions == nil,
                              let submittedText, !submittedText.isEmpty, let submittedAtMs,
                              let timestamp = self.timestampMs(message.timestamp), timestamp >= submittedAtMs,
                              MessageEntry(message, source: raw).text.contains(submittedText)
                    {
                        legacyMatches += 1
                        fallback = followingReply
                    }
                    followingReply = nil
                } else if consumedEventID == nil, let candidate = message.transcriptRunID, candidate != runID {
                    followingReply = nil
                } else {
                    let entry = MessageEntry(message, source: raw)
                    guard isTerminal(entry) else { continue }
                    if direct { return entry }
                    followingReply = entry
                }
            }
        }
        return foundUser || legacyMatches == 1 ? fallback : nil
    }

    public nonisolated static func makeWatchItems(
        from rawMessages: [OpenClawKit.AnyCodable]) -> [OpenClawWatchChatItem]
    {
        var occurrences: [String: Int] = [:]
        let identified = rawMessages.compactMap { raw -> MessageEntry? in
            guard let message = self.decodeMessage(raw),
                  !message.isToolResult, message.role.lowercased() != "tool" else { return nil }
            return MessageEntry(message, source: raw)
        }.filter { !$0.text.isEmpty }.map { entry in
            let baseID = entry.message.transcriptMessageID.map { "\(entry.message.role)-\($0)" }
                ?? Self.fallbackKey(entry)
            occurrences[baseID, default: 0] += 1
            return (entry, "\(baseID)-\(occurrences[baseID]!)")
        }
        return identified.suffix(Self.previewItemLimit).map { entry, stableID in
            OpenClawWatchChatItem(
                id: stableID,
                role: entry.message.role,
                text: Self.truncatedText(entry.text),
                timestampMs: Self.timestampMs(entry.message.timestamp))
        }
    }

    private nonisolated static func isTerminalAssistant(_ entry: MessageEntry) -> Bool {
        guard entry.message.role.lowercased() == "assistant", !entry.text.isEmpty else { return false }
        if entry.isMessageToolMirror { return true }
        guard let stopReason = entry.message.stopReason?.lowercased() else { return false }
        // Progress rows are not final replies; the later assistant row owns completion.
        return stopReason != "tooluse" && stopReason != "tool_use" && stopReason != "tool_calls"
    }

    private nonisolated static func decodeMessage(_ raw: OpenClawKit.AnyCodable) -> OpenClawChatMessage? {
        try? GatewayPayloadDecoding.decode(raw, as: OpenClawChatMessage.self)
    }

    private nonisolated static func fallbackKey(_ entry: MessageEntry) -> String {
        let timestamp = Self.timestampMs(entry.message.timestamp).map(String.init) ?? "missing"
        let source = "\(entry.message.role)\u{0}\(timestamp)\u{0}\(entry.text)"
        let digest = SHA256.hash(data: Data(source.utf8))
            .map { String(format: "%02x", $0) }
            .joined()
        return "\(entry.message.role)-\(digest)"
    }

    private nonisolated static func truncatedText(_ text: String) -> String {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count > 240 else { return trimmed }
        return "\(trimmed.prefix(237))..."
    }

    private nonisolated static func timestampMs(_ timestamp: Double?) -> Int64? {
        guard let timestamp, timestamp.isFinite, timestamp >= 0 else { return nil }
        let milliseconds = timestamp > 100_000_000_000 ? timestamp : timestamp * 1000
        guard milliseconds <= 32_503_680_000_000 else { return nil }
        return Int64(milliseconds)
    }
}
