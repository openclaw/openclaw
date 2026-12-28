#if os(watchOS) || (Talk && canImport(ElevenLabsKit) && (os(iOS) || os(macOS)))
import Foundation
import OpenClawProtocol

@MainActor
public struct RealtimeTalkRelayToolCall {
    private struct ToolCallStartResponse: Decodable {
        let runId: String?
        let idempotencyKey: String?
    }

    private struct ChatCompletionResult {
        let text: String?
        let failed: Bool
    }

    private struct RelayChatEvent: Decodable {
        let state: String?
        let message: AnyCodable?
    }

    private static let requestTimeoutMs: Double = 30000
    private static let terminalReplyWaitMs = 10000
    private static let terminalReplyRequestTimeoutMs: Double = 15000

    public let callID: String
    private let name: String
    private let args: AnyCodable?
    private let sessionKey: String
    private let relaySessionID: String

    public init?(payload: [String: AnyCodable], sessionKey: String, relaySessionID: String) {
        guard let id = payload["callId"]?.stringValue, !id.isEmpty,
              let name = payload["name"]?.stringValue, !name.isEmpty else { return nil }
        self.callID = id
        self.name = name
        self.args = payload["args"]
        self.sessionKey = sessionKey
        self.relaySessionID = relaySessionID
    }

    public func respond(
        subscribe: () async -> (AsyncStream<EventFrame>, GatewayServerEventSubscription?),
        request: (String, [String: AnyCodable], Double) async throws -> Data) async throws
    {
        let result: [String: AnyCodable]
        do {
            if self.name == "openclaw_agent_control" {
                let control = self.args?.dictionaryValue
                var payload: [String: AnyCodable] = [
                    "sessionId": AnyCodable(self.relaySessionID),
                    "sessionKey": AnyCodable(self.sessionKey),
                    "text": AnyCodable(
                        control?["text"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "status"),
                ]
                if let mode = control?["mode"]?.stringValue?.trimmedNonEmpty {
                    payload["mode"] = AnyCodable(mode)
                }
                let data = try await request("talk.session.steer", payload, Self.requestTimeoutMs)
                let response = try JSONDecoder().decode(AnyCodable.self, from: data)
                result = response.dictionaryValue ?? ["result": response]
            } else {
                let (events, subscription) = await subscribe()
                defer { subscription?.cancel() }
                try Task.checkCancellation()
                let data = try await request(
                    "talk.client.toolCall",
                    [
                        "sessionKey": AnyCodable(self.sessionKey),
                        "callId": AnyCodable(self.callID),
                        "name": AnyCodable(self.name),
                        "args": self.args ?? AnyCodable([String: AnyCodable]()),
                        "relaySessionId": AnyCodable(self.relaySessionID),
                    ],
                    Self.requestTimeoutMs)
                let start = try JSONDecoder().decode(ToolCallStartResponse.self, from: data)
                guard let runID = start.runId ?? start.idempotencyKey else {
                    throw NSError(domain: "RealtimeTalkRelay", code: 3, userInfo: [
                        NSLocalizedDescriptionKey: String(localized: "Realtime tool call did not return a run id"),
                    ])
                }
                let completion = await self.waitForChatCompletion(runId: runID, stream: events)
                let text = if completion.failed || completion.text != nil {
                    completion.text
                } else {
                    try await self.terminalReplyText(runId: runID, request: request)
                }
                result = completion.failed
                    ? ["error": AnyCodable("OpenClaw tool call failed")]
                    : ["text": AnyCodable(text ?? "OpenClaw finished with no text.")]
            }
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            result = ["error": AnyCodable(error.localizedDescription)]
        }
        try Task.checkCancellation()
        let response = try await request(
            "talk.session.submitToolResult",
            [
                "sessionId": AnyCodable(self.relaySessionID),
                "callId": AnyCodable(self.callID),
                "result": AnyCodable(result),
            ],
            Self.requestTimeoutMs)
        _ = try JSONDecoder().decode(TalkSessionOkResult.self, from: response)
    }

    private func terminalReplyText(
        runId: String,
        request: (String, [String: AnyCodable], Double) async throws -> Data) async throws -> String?
    {
        let payload: [String: AnyCodable] = [
            "runId": AnyCodable(runId),
            "timeoutMs": AnyCodable(Self.terminalReplyWaitMs),
        ]
        let response = try? await request("agent.wait", payload, Self.terminalReplyRequestTimeoutMs)
        return response.flatMap(RealtimeTalkTerminalReply.visibleText(fromAgentWait:))
    }

    private func waitForChatCompletion(
        runId: String,
        stream: AsyncStream<EventFrame>) async -> ChatCompletionResult
    {
        await withTaskGroup(of: ChatCompletionResult.self) { group in
            group.addTask {
                for await event in stream {
                    if Task.isCancelled {
                        return ChatCompletionResult(text: nil, failed: true)
                    }
                    guard GatewayPush.event(event).isTerminalChatEvent,
                          let payload = event.payload,
                          payload.dictionaryValue?["runId"]?.stringValue == runId,
                          let chatEvent = try? GatewayPayloadDecoding.decode(payload, as: RelayChatEvent.self)
                    else { continue }
                    if chatEvent.state == "final" {
                        return ChatCompletionResult(
                            text: Self.assistantText(from: chatEvent.message),
                            failed: false)
                    }
                    if chatEvent.state == "aborted" || chatEvent.state == "error" {
                        return ChatCompletionResult(text: nil, failed: true)
                    }
                }
                return ChatCompletionResult(text: nil, failed: true)
            }
            group.addTask {
                try? await Task.sleep(nanoseconds: 120 * 1_000_000_000)
                return ChatCompletionResult(text: nil, failed: true)
            }
            let result = await group.next() ?? ChatCompletionResult(text: nil, failed: true)
            group.cancelAll()
            return result
        }
    }

    private nonisolated static func assistantText(from message: AnyCodable?) -> String? {
        guard let message else { return nil }
        if let text = message.stringValue {
            return text.trimmedNonEmpty
        }
        guard let object = message.dictionaryValue else { return nil }
        if let role = object["role"]?.stringValue?.trimmedNonEmpty, role.lowercased() != "assistant" {
            return nil
        }
        guard let content = object["content"] else { return nil }
        if let text = content.stringValue {
            return text.trimmedNonEmpty
        }
        let parts = content.arrayValue?.compactMap { part -> String? in
            if let text = part.stringValue { return text.trimmedNonEmpty }
            return part.dictionaryValue?["text"]?.stringValue?.trimmedNonEmpty
        } ?? []
        return parts.joined(separator: "\n").trimmedNonEmpty
    }
}
#endif
