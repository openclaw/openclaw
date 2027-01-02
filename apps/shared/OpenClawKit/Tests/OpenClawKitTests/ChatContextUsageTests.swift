import Foundation
import Testing
@testable import OpenClawChatUI

final class ContextUsageTestTransport: @unchecked Sendable, CancellingChatTransportStub {
    func requestHealth(timeoutMs _: Int) async throws -> Bool {
        false
    }
}

struct ChatContextUsageTests {
    private func message(
        role: String = "assistant",
        usage: OpenClawChatUsage? = nil) -> OpenClawChatMessage
    {
        OpenClawChatMessage(
            id: UUID(),
            role: role,
            content: [OpenClawChatMessageContent(type: "text", text: "hi")],
            timestamp: nil,
            usage: usage)
    }

    private func usage(
        input: Int? = nil,
        output: Int? = nil,
        cacheRead: Int? = nil,
        cacheWrite: Int? = nil,
        total: Int? = nil,
        costTotal: Double? = nil,
        contextUsage: [String: Any]? = nil) throws -> OpenClawChatUsage
    {
        var payload: [String: Any] = [:]
        payload["input"] = input
        payload["output"] = output
        payload["cacheRead"] = cacheRead
        payload["cacheWrite"] = cacheWrite
        payload["total"] = total
        payload["contextUsage"] = contextUsage
        if let costTotal {
            payload["cost"] = ["total": costTotal]
        }
        let data = try JSONSerialization.data(withJSONObject: payload.compactMapValues { $0 })
        return try JSONDecoder().decode(OpenClawChatUsage.self, from: data)
    }

    private func snapshot(_ promptTokens: Int, total: Int? = nil) -> [String: Any] {
        ["state": "available", "promptTokens": promptTokens, "totalTokens": total ?? promptTokens]
    }

    /// Counters summed over a multi-call turn, far larger than the latest call's prompt.
    private func wholeTurnUsage(contextUsage: [String: Any]? = nil) throws -> OpenClawChatUsage {
        try self.usage(
            input: 100,
            output: 2000,
            cacheRead: 140_000,
            cacheWrite: 6900,
            total: 149_000,
            contextUsage: contextUsage)
    }

    @Test func `uses the newest snapshot, not a sum of runs`() throws {
        var messages = try [
            self.message(usage: self.usage(contextUsage: self.snapshot(900))),
            self.message(role: "user"),
            self.message(usage: self.usage(contextUsage: self.snapshot(1200))),
        ]
        let result = ChatContextUsageCalculator.usage(
            messages: messages,
            sessionEntry: nil,
            modelContextWindow: 4000)
        try messages.append(self.message(usage: self.wholeTurnUsage()))
        let unmeasured = ChatContextUsageCalculator.usage(
            messages: messages,
            sessionEntry: nil,
            modelContextWindow: 4000)

        #expect(result?.usedTokens == 1200)
        #expect(result?.contextWindowTokens == 4000)
        #expect(result?.percentUsed == 30)
        // An older reply's size must not stand in for a newer reply that wasn't measured.
        #expect(unmeasured == OpenClawChatContextUsage(usedTokens: nil, contextWindowTokens: 4000, totalCost: nil))
    }

    @Test func `the session total or a snapshot sizes the context, never whole-turn counters`() throws {
        let marked = try self.wholeTurnUsage(contextUsage: self.snapshot(74000, total: 75000))
        let fresh = OpenClawChatSessionEntry(key: "main", totalTokens: 30000, contextTokens: 150_000)
        var stale = fresh
        stale.totalTokensFresh = false
        func percent(_ usage: OpenClawChatUsage, _ entry: OpenClawChatSessionEntry?) -> Int? {
            ChatContextUsageCalculator.usage(
                messages: [self.message(usage: usage)],
                sessionEntry: entry,
                modelContextWindow: 150_000)?.percentUsed
        }

        #expect(percent(marked, fresh) == 20)
        #expect(percent(marked, stale) == 50)
        #expect(percent(marked, nil) == 50)
        #expect(try percent(self.wholeTurnUsage(), fresh) == 20)
        #expect(try percent(self.wholeTurnUsage(), nil) == nil)
        // The transcript cache re-decodes its own encoding; the marker must survive it.
        let restored = try JSONDecoder().decode(OpenClawChatUsage.self, from: JSONEncoder().encode(marked))
        #expect(restored == marked)
    }

    @Test(arguments: [
        #"{"state":"estimated","promptTokens":74000,"totalTokens":75000}"#,
        #"{"state":"available","promptTokens":74000}"#,
        #"{"state":"available","promptTokens":"74000","totalTokens":75000}"#,
        #""available""#,
    ])
    func `an unusable context marker keeps the counters without a context size`(marker: String) throws {
        let message = try JSONDecoder().decode(OpenClawChatMessage.self, from: Data("""
        {"role":"assistant","content":"hi","usage":{"input":700,"output":100,"cacheRead":200,"contextUsage":\(marker)}}
        """.utf8))
        let result = ChatContextUsageCalculator.usage(
            messages: [message],
            sessionEntry: nil,
            modelContextWindow: 2000)
        let presentation = try #require(ChatMessageUsagePresentation.make(
            message: message,
            contextWindowTokens: 2000))

        #expect(message.usage?.contextUsage == nil)
        #expect(result == OpenClawChatContextUsage(usedTokens: nil, contextWindowTokens: 2000, totalCost: nil))
        #expect(presentation.rows.map(\.tokens) == [200, 700, 100])
        #expect(presentation.context == nil)
    }

    @Test func `falls back to session totals without message usage`() {
        let entry = OpenClawChatSessionEntry(key: "main", totalTokens: 5000, contextTokens: 10000)
        let result = ChatContextUsageCalculator.usage(
            messages: [self.message()],
            sessionEntry: entry,
            modelContextWindow: nil)

        #expect(result?.usedTokens == 5000)
        #expect(result?.contextWindowTokens == 10000)
        #expect(result?.percentUsed == 50)
    }

    @Test func `ignores stale session totals without message usage`() {
        let entry = OpenClawChatSessionEntry(
            key: "main",
            totalTokens: 5000,
            totalTokensFresh: false,
            contextTokens: 10000)
        let result = ChatContextUsageCalculator.usage(
            messages: [self.message()],
            sessionEntry: entry,
            modelContextWindow: nil)

        #expect(result == nil)
    }

    @Test func `sums cost across all runs`() throws {
        let messages = try [
            self.message(usage: self.usage(costTotal: 0.25)),
            self.message(usage: self.usage(costTotal: 0.5, contextUsage: self.snapshot(200))),
        ]
        let result = ChatContextUsageCalculator.usage(
            messages: messages,
            sessionEntry: nil,
            modelContextWindow: nil)

        #expect(result?.totalCost == 0.75)
    }

    @Test func `no usage anywhere yields nil`() {
        let result = ChatContextUsageCalculator.usage(
            messages: [self.message()],
            sessionEntry: nil,
            modelContextWindow: 4000)

        #expect(result == nil)
    }

    @Test @MainActor func `view model resolves context totals through a selected global alias`() {
        let vm = OpenClawChatViewModel(
            sessionKey: "agent:ops:main",
            transport: ContextUsageTestTransport(),
            activeAgentId: "main",
            sessionRoutingContract: "global|main|main")
        vm.sessions = [OpenClawChatSessionEntry(
            key: "global",
            agentId: "ops",
            totalTokens: 5000,
            contextTokens: 10000)]

        #expect(vm.contextUsage?.usedTokens == 5000)
        #expect(vm.contextUsage?.contextWindowTokens == 10000)
    }

    @Test func `over budget label and ring`() {
        let usage = OpenClawChatContextUsage(usedTokens: 718_852, contextWindowTokens: 600_000, totalCost: nil)
        #expect(usage.percentUsed == 120)
        #expect(usage.fractionUsed == 1)
    }

    @Test @MainActor func `older chat uses its own window`() throws {
        let key = "agent:main:older-chat"
        let vm = OpenClawChatViewModel(sessionKey: key, transport: ContextUsageTestTransport())
        vm.sessionDefaults = OpenClawChatSessionsDefaults(model: "default-model", contextTokens: 600_000)
        vm.messages = try [self.message(usage: self.usage(contextUsage: self.snapshot(718_852)))]
        // The recent roster omits this chat. Until history supplies its row, the window is unknown.
        #expect(vm.contextUsage?.contextWindowTokens == nil)
        vm.retainedActiveSession = OpenClawChatSessionEntry(key: key, model: "session-model", contextTokens: 1_000_000)
        #expect(vm.contextUsage?.usedTokens == 718_852)
        #expect(vm.contextUsage?.percentUsed == 72)
    }

    @Test func `assistant message usage feeds the context table rows, budget and cost`() throws {
        let message = try self.message(usage: self.usage(
            input: 59,
            output: 13400,
            cacheRead: 2_200_000,
            cacheWrite: 43900,
            costTotal: 0.01234,
            contextUsage: self.snapshot(2_243_959)))

        let presentation = try #require(ChatMessageUsagePresentation.make(
            message: message,
            contextWindowTokens: 3_000_000))

        #expect(presentation.rows == [
            .init(component: .cacheRead, tokens: 2_200_000),
            .init(component: .cacheWrite, tokens: 43900),
            .init(component: .input, tokens: 59),
            .init(component: .output, tokens: 13400),
        ])
        #expect(presentation.cost == 0.01234)
        let context = try #require(presentation.context)
        #expect(context.promptTokens == 2_243_959)
        #expect(context.windowTokens == 3_000_000)
        #expect(context.percent == 75)
        // Output is not part of the prompt, so it never draws on the budget bar.
        #expect(context.segments.map(\.component) == [.cacheRead, .cacheWrite, .input])
        let fractionTotal = context.segments.map(\.fraction).reduce(0, +)
        let expectedFraction = 2_243_959.0 / 3_000_000
        #expect(abs(fractionTotal - expectedFraction) < 0.000_001)
        #expect(presentation.pressure == .warning)
    }

    @Test func `context table hides zero rows and formats cost like the web panel`() throws {
        let message = try self.message(usage: self.usage(input: 0, output: 12, cacheRead: 0, costTotal: 0.1587))
        let presentation = try #require(ChatMessageUsagePresentation.make(message: message, contextWindowTokens: nil))

        #expect(presentation.rows == [.init(component: .output, tokens: 12)])
        #expect(presentation.context == nil)
        #expect(ChatMessageUsagePresentation.cost(0.1587) == "$0.159")
        #expect(ChatMessageUsagePresentation.cost(0.15) == "$0.15")
        #expect(ChatMessageUsagePresentation.cost(0.0042) == "$0.0042")
        #expect(ChatMessageUsagePresentation.cost(1.234) == "$1.23")
        #expect(ChatMessageUsagePresentation.tokens(521_300) == "521.3k")
    }

    @Test func `usage footer belongs to the reply a run ends on, not its tool steps`() throws {
        let usage = #""usage":{"input":59,"output":13}"#
        for (reason, shows) in [("toolUse", false), ("tool_use", false), ("tool_calls", false), ("stop", true)] {
            let message = try JSONDecoder().decode(OpenClawChatMessage.self, from: Data("""
            {"role":"assistant","content":[{"type":"text","text":"Reply"}],"timestamp":1,
             "stopReason":"\(reason)",\(usage)}
            """.utf8))
            let presentation = ChatMessageUsagePresentation.make(message: message, contextWindowTokens: nil)
            #expect((presentation != nil) == shows)
        }
    }

    @Test func `usage footer sizes context from the marker and keeps whole-turn counters`() throws {
        let marked = try self.message(usage: self.wholeTurnUsage(
            contextUsage: self.snapshot(74000, total: 75000)))
        let unmarked = try self.message(usage: self.wholeTurnUsage())

        let markedPresentation = try #require(ChatMessageUsagePresentation.make(
            message: marked,
            contextWindowTokens: 150_000))
        let unmarkedPresentation = try #require(ChatMessageUsagePresentation.make(
            message: unmarked,
            contextWindowTokens: 150_000))

        // The marker sizes the budget; its parts scale into it instead of overflowing it.
        let budget = try #require(markedPresentation.context)
        #expect(budget.promptTokens == 74000)
        #expect(budget.percent == 49)
        let segmentTotal: Double = budget.segments.map(\.fraction).reduce(0, +)
        #expect(abs(segmentTotal - 74000.0 / 150_000) < 0.000_001)
        #expect(markedPresentation.pressure == .normal)
        #expect(unmarkedPresentation.context == nil)
        #expect(unmarkedPresentation.pressure == .normal)
        #expect(markedPresentation.rows == unmarkedPresentation.rows)
    }

    @Test func `context pressure excludes output tokens and clamps at one hundred percent`() throws {
        let warning = try self.message(usage: self.usage(
            input: 700,
            output: 900_000,
            cacheRead: 50,
            cacheWrite: 50,
            contextUsage: self.snapshot(800)))
        let danger = try self.message(usage: self.usage(
            input: 1200,
            output: 900_000,
            contextUsage: self.snapshot(1200)))

        let warningPresentation = try #require(ChatMessageUsagePresentation.make(
            message: warning,
            contextWindowTokens: 1000))
        let dangerPresentation = try #require(ChatMessageUsagePresentation.make(
            message: danger,
            contextWindowTokens: 1000))

        #expect(warningPresentation.context?.percent == 80)
        #expect(warningPresentation.pressure == .warning)
        #expect(dangerPresentation.context?.percent == 100)
        #expect(dangerPresentation.pressure == .danger)
        // A clamped prompt still fits the bar.
        #expect((dangerPresentation.context?.segments.map(\.fraction).reduce(0, +) ?? 0) <= 1)
    }

    @Test func `extreme decoded usage clamps without integer overflow`() throws {
        let message = try self.message(usage: self.usage(
            input: Int.max,
            cacheRead: 1,
            contextUsage: self.snapshot(Int.max)))

        let presentation = try #require(ChatMessageUsagePresentation.make(
            message: message,
            contextWindowTokens: 1))

        #expect(presentation.context?.percent == 100)
        #expect(presentation.pressure == .danger)
    }

    @Test func `usage footer is assistant-only and omits unsupported totals`() throws {
        let usage = try self.usage(total: 1200)
        let user = self.message(role: "user", usage: usage)
        let assistant = self.message(usage: usage)

        #expect(ChatMessageUsagePresentation.make(message: user, contextWindowTokens: 4000) == nil)
        #expect(ChatMessageUsagePresentation.make(message: assistant, contextWindowTokens: 4000) == nil)
    }
}
