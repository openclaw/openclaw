import Foundation
import OpenClawProtocol
import XCTest
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
final class ChatModelFallbackTests: XCTestCase {
    func testRouteReplayIsNotAnAnswer() throws {
        let notice = try self.notice()
        let model = OpenClawChatViewModel(
            sessionKey: "main",
            transport: LocalFixtureChatTransport(fixture: .appScreenshots))
        defer { model.detachTransport() }
        for message in [notice, notice] {
            _ = model.handleTransportEvent(.sessionMessage(.init(
                sessionKey: "main", message: message, messageId: "route", messageSeq: 1)))
        }
        XCTAssertFalse(model.hasRecordedFinalMessage(runId: "run"))
        let stored = try JSONEncoder().encode(model.messages)
        let restored = try JSONDecoder().decode([OpenClawChatMessage].self, from: stored)
        let rows = ChatTranscriptRow.build(from: restored)
        XCTAssertEqual(rows.count, 1)
        guard case let .historyDivider(line) = rows.first else { return XCTFail("Expected a route notice") }
        XCTAssertTrue(line.label.contains("OpenAI"))
        XCTAssertTrue(line.label.contains("ClawRouter"))
        XCTAssertEqual(line.metric, "Rate limit reached")
    }

    func testHistoryKeepsDistinctTransitionsAndTheReply() async throws {
        let route = try self.notice()
        var replay = route
        replay.idempotencyKey = nil
        let switchModel = try self.notice(to: "anthropic/claude-sonnet-4", reason: "timeout", id: "switch")
        let choices = ["openai/gpt-4o", "anthropic/claude-sonnet-4"].map { ref in
            OpenClawChatModelChoice(
                modelID: ref, name: "Review", provider: String(ref.prefix { $0 != "/" }), contextWindow: nil)
        }
        XCTAssertEqual(
            switchModel.modelFallback?.label(choices: choices),
            "Model: openai/gpt-4o → anthropic/claude-sonnet-4")
        let routed = try self.notice(to: "router/anthropic/claude-sonnet-4")
        XCTAssertEqual(routed.modelFallback?.label(choices: [choices[1]]), "Model: GPT-4o → Review")
        let restore = try self.notice(
            from: "anthropic/claude-sonnet-4", to: "openai/gpt-4o", reason: nil, phase: "restored", id: "back")
        let next = try self.notice(id: "next", run: "other")
        let reply = OpenClawChatMessage(role: "assistant", content: [.init(type: "text", text: "Done")], timestamp: 1)
        let compact = OpenClawChatMessage(
            role: "system", content: [], timestamp: 2,
            historyMarker: .init(kind: "compaction", id: "compact", tokensBefore: 200, tokensAfter: 100))
        let data = try JSONEncoder().encode([replay, route, reply, compact, switchModel, restore, next])
        let raw = try JSONDecoder().decode([AnyCodable].self, from: data)
        let history = await OpenClawChatViewModel.decodeMessages(raw)
        let rows = ChatTranscriptRow.build(from: history)
        XCTAssertEqual(rows.count, 6)
        let labels = rows.compactMap { row -> String? in
            guard case let .historyDivider(line) = row else { return nil }
            return line.label
        }
        XCTAssertEqual(labels, [
            "Route: OpenAI → ClawRouter", "Compacted history", "Model: GPT-4o → Claude Sonnet 4",
            "Back to GPT-4o", "Route: OpenAI → ClawRouter",
        ])
        guard rows.count == 6, case let .message(answer) = rows[1] else { return XCTFail("Missing reply") }
        XCTAssertEqual(answer.content.first?.text, "Done")
        XCTAssertEqual(OpenClawChatViewModel.dedupeMessages([route, replay]).count, 1)
    }

    func testAnIdleReturnShowsOneLinePerRequest() throws {
        func reply(_ id: String, before: Int?) -> String {
            let size = before.map { #","promptTokensBefore":\#($0)"# } ?? ""
            return #"{"role":"assistant","provider":"openai","model":"gpt-4o","content":"\#(id)","#
                + #""usage":{"input":10,"contextUsage":{"state":"available","promptTokens":59000,"totalTokens":59100}},"#
                + #""__openclaw":{"id":"\#(id)","contextHandoff":{"omitted":40,"idle":true\#(size)}}}"#
        }
        let rows = [
            #"{"role":"user","content":"Hello again","__openclaw":{"id":"ask"}}"#,
            reply("first", before: 212_000),
            #"{"role":"user","content":"Faster","__openclaw":{"id":"steer","steerTargetRunId":"run"}}"#,
            reply("second", before: 212_000),
            #"{"role":"user","content":"photo.png","__openclaw":{"id":"late","lateMedia":true}}"#,
            reply("retry", before: 212_000),
            #"{"role":"user","content":"And now?","__openclaw":{"id":"next"}}"#,
            reply("third", before: nil),
            #"{"role":"assistant","content":"Plain","__openclaw":{"id":"plain","contextHandoff":{"omitted":4}}}"#,
            #"{"role":"system","content":"Compaction","__openclaw":{"id":"summary","kind":"compaction","#
                + #""idle":true,"tokensBefore":180000,"tokensAfter":42000}}"#,
        ]
        let decoded = try JSONDecoder().decode(
            [OpenClawChatMessage].self, from: Data("[\(rows.joined(separator: ","))]".utf8))
        let saved = try JSONDecoder().decode([OpenClawChatMessage].self, from: JSONEncoder().encode(decoded))
        for messages in [decoded, saved] {
            let built = ChatTranscriptRow.build(from: messages)
            let lines = built.enumerated().compactMap { index, row -> String? in
                guard case let .historyDivider(line) = row else { return nil }
                return "\(index) " + [line.label, line.metric].compactMap(\.self).joined(separator: " · ")
            }
            XCTAssertEqual(
                lines,
                ["1 Idle compacted · 212k → 59k tokens", "8 Idle compacted", "11 Idle compacted · 180k → 42k tokens"])
            XCTAssertEqual(Set(built.map(\.id)).count, built.count)
        }
    }

    func testOnlyCompleteAssistantNoticesReplaceProse() throws {
        let original = try self.notice()
        let prose = try XCTUnwrap(original.content.first?.text)
        for message in try [
            self.notice(role: "user"),
            self.notice(kind: "channel-final"),
            self.notice(phase: "retry"),
            self.notice(to: ""),
            self.notice(run: " "),
            self.notice(reason: 7),
            self.notice(mixed: true),
            OpenClawChatMessage(role: "assistant", content: original.content, timestamp: 0),
            OpenClawChatMessage(role: "user", content: original.content, timestamp: 0),
        ] {
            guard case let .message(kept) = ChatTranscriptRow(message) else { return XCTFail("Lost prose") }
            XCTAssertEqual(kept.content.first?.text, prose)
        }
        let unknown = try self.notice(reason: "unclassified")
        guard case let .historyDivider(line) = ChatTranscriptRow(unknown) else { return XCTFail("Missing notice") }
        XCTAssertNil(line.metric)
        let back = try self.notice(
            from: "clawrouter/openai/gpt-4o", to: "openai/gpt-4o", reason: nil, phase: "restored")
        guard case let .historyDivider(returned) = ChatTranscriptRow(back) else { return XCTFail("Missing return") }
        XCTAssertEqual(returned.label, "Back to GPT-4o via OpenAI")
        XCTAssertNil(returned.metric)
    }

    private func notice(
        role: String = "assistant", kind: String = "model-fallback", from: String = "openai/gpt-4o",
        to: String = "clawrouter/openai/gpt-4o", reason: Any? = "rate_limit", phase: String? = nil,
        id: String = "route", run: String = "run", mixed: Bool = false) throws -> OpenClawChatMessage
    {
        var marker: [String: Any] = ["kind": kind, "runId": run, "fromModel": from, "toModel": to]
        marker["reason"] = reason
        marker["phase"] = phase
        let text = "Model switched from openai/gpt-4o to clawrouter/openai/gpt-4o (rate_limit)."
        var content = [["type": "text", "text": text]]
        if mixed { content.append(["type": "text", "text": "Keep me"]) }
        let data = try JSONSerialization.data(withJSONObject: [
            "role": role, "provider": "openclaw", "model": "delivery-mirror", "content": content,
            "__openclaw": ["id": id, "runId": run, "idempotencyKey": "model-fallback:\(id)"],
            "openclawDeliveryMirror": marker,
        ] as [String: Any])
        return try JSONDecoder().decode(OpenClawChatMessage.self, from: data)
    }
}
