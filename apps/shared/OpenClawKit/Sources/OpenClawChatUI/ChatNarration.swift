import Foundation

/// Live commentary is a display projection, never a second durable transcript.
/// Canonical history takes over each exact run/item without losing its row identity.
struct ChatNarration {
    private struct Segment {
        let runID: String
        let itemID: String?
        let eventID: String
        let followingCallID: String?
        let sequence: Int?
        var message: OpenClawChatMessage
        var cliUTF8End: Int?
    }

    private var segments: [Segment] = []

    var isEmpty: Bool {
        self.segments.isEmpty
    }

    @discardableResult
    mutating func receive(_ event: OpenClawAgentEventPayload, history: [OpenClawChatMessage]) -> Bool {
        let text = (event.data["progressText"]?.value as? String ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let phase = event.data["phase"]?.value as? String
        // Match the Gateway's completed-preamble contract: growing previews are
        // not transcript rows, but an empty update can retract a sealed item.
        guard text.isEmpty || (phase != "start" && phase != "update") else { return false }
        let rawItemID = event.data["itemId"]?.value as? String ?? event.data["id"]?.value as? String
        let key = ChatPayloadDecoding.trimmedNonEmptyString(rawItemID)
        if let key, history.contains(where: {
            $0.streamSegmentID == key && ($0.transcriptRunID ?? $0.streamFallback?.runId) == event.runId
        }) { return false }
        let index = self.segments.firstIndex {
            $0.runID == event.runId && (key != nil
                ? $0.itemID == key : $0.eventID == event.id)
        }
        let previous = index.map { self.segments[$0] }
        if let sequence = event.seq, let previousSequence = previous?.sequence,
           sequence <= previousSequence { return false }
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
            followingCallID: nil,
            sequence: event.seq,
            message: message)
        if let index {
            self.segments[index] = segment
        } else if key != nil || !text.isEmpty {
            // Retractions also own a sequence before the first local render;
            // an older reconnect snapshot must not resurrect the removed item.
            self.segments.append(segment)
        } else {
            return false
        }
        return true
    }

    mutating func appendCLICommentary(
        _ text: String, before tool: OpenClawChatPendingToolCall, runID: String, end: Int)
    {
        let message = OpenClawChatMessage(
            role: "assistant",
            content: [.init(type: "text", text: text)],
            timestamp: tool.startedAt,
            transcriptRunID: runID,
            phase: "commentary")
        self.segments.append(Segment(
            runID: runID,
            itemID: nil,
            eventID: tool.id,
            followingCallID: tool.id,
            sequence: nil,
            message: message,
            cliUTF8End: end))
    }

    mutating func reconcileCLICommentary(runID: String, saved: String) -> Bool {
        var changed = false
        for index in self.segments.indices.reversed() {
            let segment = self.segments[index]
            guard segment.runID == runID, let end = segment.cliUTF8End,
                  let note = segment.message.content.first?.text else { continue }
            let offset = end - note.utf8.count
            guard offset >= 0, offset < saved.utf8.count else { continue }
            let overlap = saved.utf8.dropFirst(offset)
            if overlap.starts(with: note.utf8) {
                self.segments.remove(at: index)
            } else if note.utf8.starts(with: overlap) {
                let boundary = note.utf8.index(note.startIndex, offsetBy: overlap.count)
                guard let split = String.Index(boundary, within: note) else { continue }
                self.segments[index].message.content[0].text = String(note[split...].drop(while: \.isNewline))
            } else {
                continue
            }
            changed = true
        }
        return changed
    }

    static func insertionIndex(for note: OpenClawChatMessage, in messages: [OpenClawChatMessage]) -> Int {
        let owner = (note.transcriptRunID ?? note.streamFallback?.runId).flatMap { run in
            messages.firstIndex {
                $0.role.lowercased() == "user" && ($0.transcriptRunID == run || $0.idempotencyKey == "\(run):user")
            }
        }
        let start = owner.map { messages.index(after: $0) } ?? messages.startIndex
        guard let timestamp = note.timestamp else { return messages.endIndex }
        return messages[start...].firstIndex { ($0.timestamp.map { $0 > timestamp }) == true } ?? messages.endIndex
    }

    func projecting(_ messages: [OpenClawChatMessage]) -> [OpenClawChatMessage] {
        var result = messages
        var currentRunID: String?
        var start = result.startIndex
        for segment in self.segments {
            guard ChatMessageVisibleText.hasVisibleText(in: segment.message) else { continue }
            if result.count == messages.count {
                result.reserveCapacity(messages.count + self.segments.count)
            }
            if segment.runID != currentRunID {
                currentRunID = segment.runID
                let userKey = "\(segment.runID):user"
                let owner = result.firstIndex {
                    ($0.transcriptRunID == segment.runID || $0.idempotencyKey == userKey) &&
                        $0.role.lowercased() == "user"
                }
                start = owner.map { result.index(after: $0) } ?? result.startIndex
            }
            let index = segment.message.timestamp.flatMap { timestamp in
                result[start...].firstIndex { ($0.timestamp.map { $0 > timestamp }) == true }
            } ?? result.endIndex
            result.insert(segment.message, at: index)
            #if os(iOS)
            result[index].isTransientNarration = true
            #endif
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
                          message.content.contains { $0.id == callID && $0.isToolCall } &&
                              (message.workRunID == nil || message.workRunID == segment.runID)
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
            messages[index].isTransientNarration = false
            return true
        }
        return (messages, self.segments.count != previousCount)
    }
}

extension OpenClawChatViewModel {
    /// The CLI streams one cumulative assistant item across tool calls. Only its unsealed
    /// suffix belongs in the trailing bubble; a terminal replacement starts its own text.
    func updateCLIAssistantText(_ text: String, runID: String) {
        let prior = self.cliAssistantStream
        let prefix = prior?.runID == runID ? prior?.sealedPrefix ?? "" : ""
        let remaining: Substring? = if prefix.isEmpty {
            nil
        } else if text.utf8.starts(with: prefix.utf8),
                  let end = String.Index(text.utf8.index(text.startIndex, offsetBy: prefix.utf8.count), within: text)
        {
            text[end...]
        } else {
            text.hasPrefix(prefix) ? text.dropFirst(prefix.count) : nil
        }
        self.cliAssistantStream = (runID, text, remaining == nil ? "" : prefix)
        let suffix = remaining.map { String($0.drop(while: \.isNewline)) } ?? text
        self.updateStreamingAssistantText(suffix.isEmpty ? nil : suffix, runID: runID)
    }

    func sealCLIAssistantText(before tool: OpenClawChatPendingToolCall) {
        guard var source = self.cliAssistantStream, source.runID == tool.runID,
              self.streamingAssistantRunID == source.runID, let text = self.streamingAssistantText
        else { return }
        if let visible = self.liveText(text), !visible.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            self.narration.appendCLICommentary(
                visible, before: tool, runID: source.runID, end: source.text.utf8.count)
        }
        source.sealedPrefix = source.text
        self.cliAssistantStream = source
        self.updateStreamingAssistantText(nil)
    }

    func handleAgentNarration(_ event: OpenClawAgentEventPayload) {
        guard event.stream == "item", event.data["kind"]?.value as? String == "preamble",
              self.ownsLiveTelemetryRun(event.runId)
        else { return }
        if !self.isApplyingRunSnapshot { self.recordLiveUpdate(for: event.runId, carriesText: false) }
        var narration = self.narration
        guard narration.receive(event, history: self.messages) else { return }
        self.narration = narration
        self.markTimelineChanged()
    }
}

extension OpenClawChatMessage {
    /// Text blocks as sent, without Markdown parsing, for comparing transcript and streaming sources.
    var rawText: String {
        self.untrimmedRawText.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var untrimmedRawText: String {
        self.content.compactMap {
            ChatMessageVisibleText.isVisibleContentType($0.type, role: self.role) ? $0.text : nil
        }.joined(separator: "\n")
    }
}
