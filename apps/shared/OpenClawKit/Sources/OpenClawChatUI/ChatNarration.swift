import Foundation

/// Live commentary is a display projection, never a second durable transcript.
/// Canonical history takes over each exact run/item without losing its row identity.
struct ChatNarration {
    private struct Segment {
        let runID: String
        let itemID: String?
        let eventID: String
        var followingCallID: String?
        let sequence: Int?
        let message: OpenClawChatMessage
    }

    private var segments: [Segment] = []

    mutating func receive(_ event: OpenClawAgentEventPayload, history: [OpenClawChatMessage]) {
        let text = (event.data["progressText"]?.value as? String ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let phase = event.data["phase"]?.value as? String
        // Match the Gateway's completed-preamble contract: growing previews are
        // not transcript rows, but an empty update can retract a sealed item.
        guard text.isEmpty || (phase != "start" && phase != "update") else { return }
        let rawItemID = event.data["itemId"]?.value as? String ?? event.data["id"]?.value as? String
        let key = ChatPayloadDecoding.trimmedNonEmptyString(rawItemID)
        if let key, history.contains(where: {
            $0.streamSegmentID == key && ($0.transcriptRunID ?? $0.streamFallback?.runId) == event.runId
        }) { return }
        let index = self.segments.firstIndex {
            $0.runID == event.runId && (key != nil
                ? $0.itemID == key : $0.eventID == event.id)
        }
        let previous = index.map { self.segments[$0] }
        if let sequence = event.seq, let previousSequence = previous?.sequence,
           sequence <= previousSequence { return }
        let message = OpenClawChatMessage(
            id: previous?.message.id ?? UUID(),
            role: "assistant",
            content: [.init(type: "text", text: text, mimeType: nil, fileName: nil, content: nil)],
            timestamp: previous?.message.timestamp ?? event.ts.map(Double.init),
            transcriptRunID: event.runId,
            phase: "commentary",
            streamFallback: key.map { .init(source: "segment", itemId: $0, runId: event.runId) })
        let segment = Segment(
            runID: event.runId,
            itemID: key,
            eventID: event.id,
            followingCallID: previous?.followingCallID,
            sequence: event.seq,
            message: message)
        if let index {
            self.segments[index] = segment
        } else if key != nil || !text.isEmpty {
            // Retractions also own a sequence before the first local render;
            // an older reconnect snapshot must not resurrect the removed item.
            self.segments.append(segment)
        }
    }

    mutating func appendCLICommentary(_ text: String, before tool: OpenClawChatPendingToolCall, runID: String) {
        let message = OpenClawChatMessage(
            role: "assistant",
            content: [.init(type: "text", text: text)],
            timestamp: tool.startedAt,
            transcriptRunID: runID,
            phase: "commentary")
        self.segments.append(Segment(
            runID: runID, itemID: nil, eventID: tool.id, followingCallID: tool.id, sequence: nil, message: message))
    }

    mutating func recordFollowingTool(_ event: OpenClawAgentEventPayload) {
        guard event.data["phase"]?.stringValue == "start", let id = event.data["toolCallId"]?.stringValue,
              let sequence = event.seq else { return }
        for index in self.segments.indices where self.segments[index].runID == event.runId &&
            self.segments[index].followingCallID == nil && self.segments[index].sequence.map({ $0 < sequence }) == true
        {
            self.segments[index].followingCallID = id
        }
    }

    func projecting(_ messages: [OpenClawChatMessage]) -> [OpenClawChatMessage] {
        var result = messages
        for segment in self.segments {
            if let itemID = segment.itemID,
               result.contains(where: {
                   $0.streamSegmentID == itemID &&
                       ($0.transcriptRunID ?? $0.streamFallback?.runId) == segment.runID
               })
            {
                continue
            }
            guard ChatMessageVisibleText.hasVisibleText(in: segment.message) else { continue }
            let owner = result.firstIndex {
                $0.role.lowercased() == "user" &&
                    ($0.transcriptRunID == segment.runID || $0.idempotencyKey == "\(segment.runID):user")
            }
            let start = owner.map { result.index(after: $0) } ?? result.startIndex
            // The push contains only the call, dated to the start of its provider message. Its event
            // followed the sealed preamble; the older receipt timestamp must not invert those rows.
            let following = segment.followingCallID.flatMap { id in
                result[start...].firstIndex { message in
                    message.workRunID == segment.runID && message.content.contains { $0.isToolCall && $0.id == id }
                }
            }
            let index = following ?? segment.message.timestamp.flatMap { timestamp in
                result[start...].firstIndex { ($0.timestamp.map { $0 > timestamp }) == true }
            } ?? result.endIndex
            result.insert(segment.message, at: index)
        }
        return result
    }

    mutating func reconcile(
        _ messages: [OpenClawChatMessage],
        settled: Bool) -> (messages: [OpenClawChatMessage], changed: Bool)
    {
        var messages = messages
        let previousCount = self.segments.count
        self.segments.removeAll { segment in
            let index: Int?
            if let itemID = segment.itemID {
                index = messages.firstIndex {
                    $0.streamSegmentID == itemID && ($0.transcriptRunID ?? $0.streamFallback?.runId) == segment.runID
                }
            } else if let callID = segment.followingCallID,
                      let call = messages.firstIndex(where: { message in
                          (message.workRunID == nil || message.workRunID == segment.runID) &&
                              message.content.contains { $0.isToolCall && $0.id == callID }
                      }), call > messages.startIndex
            {
                // CLI history has no segment ID. Its exact following call identifies this
                // commentary, even if another step narrated the same words.
                let previous = messages[call - 1]
                index = previous.role == "assistant" && previous.rawText == segment.message.rawText &&
                    (previous.workRunID == nil || previous.workRunID == segment.runID) ? call - 1 : nil
            } else {
                index = nil
            }
            guard let index else { return settled }
            // Retire the transient copy while preserving the canonical Markdown
            // and the live row's SwiftUI identity across the handoff.
            messages[index].id = segment.message.id
            return true
        }
        return (messages, self.segments.count != previousCount)
    }
}

extension OpenClawChatViewModel {
    var transcriptMessages: [OpenClawChatMessage] {
        self.narration.projecting(self.messages)
    }

    /// The CLI streams one cumulative assistant item across tool calls. Only its unsealed
    /// suffix belongs in the trailing bubble; a terminal replacement starts its own text.
    func updateCLIAssistantText(_ text: String, runID: String) {
        let prior = self.cliAssistantStream
        let prefix = prior?.runID == runID ? prior?.sealedPrefix ?? "" : ""
        let sealed = text.hasPrefix(prefix) ? prefix : ""
        self.cliAssistantStream = (runID, text, sealed)
        let suffix = sealed.isEmpty ? text : String(text.dropFirst(sealed.count).drop(while: { $0.isNewline }))
        self.updateStreamingAssistantText(suffix.isEmpty ? nil : suffix, runID: runID)
    }

    func sealCLIAssistantText(before tool: OpenClawChatPendingToolCall) {
        guard var source = self.cliAssistantStream, source.runID == tool.runID,
              self.streamingAssistantRunID == source.runID, let text = self.streamingAssistantText
        else { return }
        if let visible = self.liveText(text), !visible.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            self.narration.appendCLICommentary(visible, before: tool, runID: source.runID)
        }
        source.sealedPrefix = source.text
        self.cliAssistantStream = source
        self.updateStreamingAssistantText(nil)
    }

    func handleAgentNarration(_ event: OpenClawAgentEventPayload) {
        guard event.stream == "item", self.ownsLiveTelemetryRun(event.runId) else { return }
        if event.data["kind"]?.stringValue == "tool" {
            self.narration.recordFollowingTool(event)
            return
        }
        guard event.data["kind"]?.stringValue == "preamble" else { return }
        // Live commentary supersedes older idle snapshots; replay must not
        // invalidate the history response that owns its own adoption.
        if !self.isApplyingRunSnapshot { self.invalidateRunSnapshots() }
        self.narration.receive(event, history: self.messages)
        self.markTimelineChanged()
    }
}

extension OpenClawChatMessage {
    /// Text blocks as sent, without Markdown parsing, for comparing transcript and streaming sources.
    var rawText: String {
        self.content.compactMap {
            ChatMessageVisibleText.isVisibleContentType($0.type, role: self.role) ? $0.text : nil
        }.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
