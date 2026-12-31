import Foundation
import Observation
import OpenClawKit
import Synchronization
import Testing
@testable import OpenClawChatUI

@Suite("Chat source previews")
struct ChatSourcePreviewTests {
    private let runID = "source-run"
    private let first = "https://example.com/article"
    private let second = "https://example.org/page"

    @Test func `completed answer uses cited normalized results from its own run`() {
        let answer = self.answer("[First](\(self.first)#section) and [second](\(self.second)).")
        let search = self.search([
            self.row(self.first, title: "**Useful** title", snippet: "Recorded search snippet."),
            self.row(self.second, title: "Second page", snippet: "A second snippet."),
            self.row("https://uncited.example.com/", title: "Uncited", snippet: "Never shown."),
        ])
        let page = String(repeating: "A readable paragraph recorded from the fetched page. ", count: 3)
        var projector = ChatSourcePreviewProjector()
        let result = projector.project([
            self.search([self.row(self.first, title: "Wrong run", snippet: "Wrong run")], run: "other-run"),
            search,
            self.fetch(self.first, final: self.first, title: "Fetched title", text: "# Heading\n\n\(page)"),
            answer,
        ])[answer.id] ?? []
        #expect(result.map(\.title) == ["Fetched title", "Second page"])
        #expect(result.map(\.excerptKind) == [.page, .search])
        #expect(result.first?.excerpt == page.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    @Test func `Markdown code images and uncited text do not become sources`() {
        let answer = self.answer("""
        `[inline](\(self.first))`
        ```markdown
        [fenced](\(self.first))
        ```
        ![image](\(self.first))
        [Actual][ref]

        [ref]: \(self.second)
        """)
        var projector = ChatSourcePreviewProjector()
        let result = projector.project([
            self.search([self.row(self.first), self.row(self.second)]), answer,
        ])[answer.id] ?? []
        #expect(result.map(\.url.absoluteString) == [self.second])
    }

    @Test func `failures and mismatched tool identity are excluded`() throws {
        let answer = self.answer("[source](\(self.first))")
        let payload = self.searchPayload([self.row(self.first)])
        let cases: [[OpenClawChatMessage]] = [
            [self.tool(payload, name: "web_search", error: true)],
            [self.tool(payload, name: "exec")],
            [self.call("web_fetch"), self.tool(payload, name: "web_search")],
            [self.fetch(self.first, final: self.first, status: 403)],
            [self.tool(payload, name: "web_search", run: "other-run")],
        ]
        for messages in cases {
            var projector = ChatSourcePreviewProjector()
            #expect((projector.project(messages + [answer])[answer.id] ?? []).isEmpty)
        }
        let raw: [String: Any] = [
            "role": "assistant", "__openclaw": ["runId": self.runID],
            "content": [[
                "type": "tool_result",
                "tool_use_id": "call",
                "name": "web_search",
                "runId": "other-run",
                "details": payload,
            ]],
        ]
        let contradictory = try JSONDecoder().decode(
            OpenClawChatMessage.self, from: JSONSerialization.data(withJSONObject: raw))
        var projector = ChatSourcePreviewProjector()
        #expect((projector.project([self.call("web_search"), contradictory, answer])[answer.id] ?? []).isEmpty)
        #expect(contradictory.content.first?.id == "call")
        let roundTrip = try JSONDecoder().decode(
            OpenClawChatMessage.self, from: JSONEncoder().encode(contradictory))
        #expect(roundTrip.content.first?.runId == "other-run")
    }

    @Test func `recorded redirects collapse aliases and later fetches refresh the destination`() {
        let answer = self.answer("[original](\(self.first)) and [destination](\(self.second))")
        let page = String(repeating: "Fresh page paragraph. ", count: 5)
        var projector = ChatSourcePreviewProjector()
        let result = projector.project([
            self.search([self.row(self.first, snippet: "Old search snippet")]),
            self.fetch(self.first, final: self.second, title: "Initial destination"),
            self.fetch(self.second, final: self.second, title: "Refreshed destination", text: page),
            answer,
        ])[answer.id] ?? []
        #expect(result.count == 1)
        #expect(result.first?.url.absoluteString == self.second)
        #expect(result.first?.title == "Refreshed destination")
        #expect(result.first?.excerptKind == .page)
    }

    private let savedOutput = "/tmp/openclaw-web-fetch-\(String(repeating: "x", count: 60)).txt"

    @Test func `a spill footer is cut only when it names the saved file`() {
        let answer = self.answer("[source](\(self.first))")
        let prose = "This recorded page paragraph describes the coastal walking trail and its sheltered picnic spots."
        let quoted = "[Full output: " + Array(repeating: "ordinary words", count: 6).joined(separator: " ") + "]"
        func excerpt(_ text: String, spill: String?) -> String? {
            var projector = ChatSourcePreviewProjector()
            return (projector.project([
                self.fetch(self.first, final: self.first, text: text, spill: spill),
                answer,
            ])[answer.id] ?? []).first?.excerpt
        }
        #expect(excerpt("# Heading\n\n\(prose)", spill: self.savedOutput) == prose)
        #expect(excerpt(quoted, spill: nil) == quoted)
        #expect(excerpt("# Heading\n\n[Full output: \(self.savedOutput)]", spill: self.savedOutput) == nil)
    }

    @Test func `page headings and provider answers never masquerade as recorded excerpts`() {
        let answer = self.answer("[source](\(self.first))")
        var projector = ChatSourcePreviewProjector()
        let result = projector.project([
            self.tool([
                "kind": "answer", "answer": "Combined answer",
                "citations": [self.row(self.first)],
            ], name: "web_search"),
            self.fetch(
                self.first, final: self.first,
                text: "# Heading\n\n- Navigation\n- More navigation\n\n[Full output: \(self.savedOutput)]",
                spill: self.savedOutput),
            answer,
        ])[answer.id] ?? []
        #expect(result.count == 1)
        #expect(result.first?.excerpt == nil)
    }

    @Test func `credentials unsafe schemes and dedicated GitHub items are excluded before card limit`() {
        let excluded = (1...9).map { "https://github.com/example/project/issues/\($0)" }
            + ["https://user:password@example.com/private", "javascript:alert(1)"]
        let valid = ["https://github.com/example/project", "https://docs.example.com/chat/guide"]
        let links = excluded + valid + [self.first]
        let answer = self.answer(links.map { "[link](\($0))" }.joined(separator: " "))
        var projector = ChatSourcePreviewProjector()
        let result = projector.project([
            self.search(links.map { self.row($0) }),
            self.fetch(self.first, final: "https://github.com/example/project/pull/42"),
            answer,
        ])[answer.id] ?? []
        #expect(result.map(\.url.absoluteString) == valid)
    }

    @Test func `session links and redirect targets are excluded only at the configured origins before the limit`() throws {
        let context = try OpenClawChatSourceContext(
            gatewayURL: #require(URL(string: "https://gateway.example.com/control/")),
            basePath: "/control",
            publicOrigin: URL(string: "https://public.example.com"))
        let sessions = (1...9).map { "https://gateway.example.com/control/chat/main/session-\($0)" }
        let links = sessions + [
            "https://public.example.com/control/dashboard/main",
            self.first,
            "https://external.example.com/control/chat/main",
            "https://gateway.example.com/control/chat",
            "https://gateway.example.com/docs/chat/guide",
        ]
        let answer = self.answer(links.map { "[link](\($0))" }.joined(separator: " "))
        var projector = ChatSourcePreviewProjector()
        let result = projector.project([
            self.search(links.map { self.row($0) }),
            self.fetch(self.first, final: "https://gateway.example.com/control/chat/main/redirect"), answer,
        ], context: context)[answer.id] ?? []
        #expect(result.map(\.url.absoluteString) == Array(links.suffix(3)))
    }

    @Test(arguments: [
        (native: "/team%20a", configured: "", encoded: "/team%20a", distinct: "/team%2520a"),
        (native: "/%E7%A0%94%E7%A9%B6", configured: "", encoded: "/%E7%A0%94%E7%A9%B6", distinct: "/research"),
        (native: "/team%2Fa", configured: "", encoded: "/team%2Fa", distinct: "/team/a"),
        (native: "/socket", configured: "/team a", encoded: "/team%20a", distinct: "/team%2520a"),
        (native: "/socket", configured: "/研究", encoded: "/%E7%A0%94%E7%A9%B6", distinct: "/research"),
    ])
    func `loaded context excludes encoded mounted sessions without collapsing distinct paths`(
        mount: (native: String, configured: String, encoded: String, distinct: String)) async throws
    {
        let origin = "https://gateway.example.com"
        let publicOrigin = "https://public.example.com"
        let config = try JSONSerialization.data(withJSONObject: [
            "runtimeConfig": ["gateway": [
                "controlUi": ["basePath": mount.configured],
                "publicOrigin": publicOrigin,
            ]],
        ])
        let gatewayURL = try #require(URL(string: "wss://gateway.example.com/socket"))
        let controlPageURL = try #require(URL(string: origin + mount.native))
        let resources = OpenClawChatSourceResources(
            gatewayURL: gatewayURL,
            nativeControlPageURL: controlPageURL,
            request: { _, _ in
                Issue.record("Accepted configuration should not require an HTTP bootstrap request")
                throw URLError(.unsupportedURL)
            },
            loadConfig: { config },
            isCurrent: { true })
        let loadedContext = await resources.loadContext()
        let context = try #require(loadedContext)
        let session = origin + mount.encoded + "/chat/main/~key/session"
        let dashboard = publicOrigin + mount.encoded + "/dashboard/main/session"
        let distinct = origin + mount.distinct + "/chat/main/session"
        let external = "https://external.example.com" + mount.encoded + "/chat/main/session"
        let links = [session, dashboard, self.first, distinct, external, self.second]
        let answer = self.answer(links.map { "[link](\($0))" }.joined(separator: " "))
        var projector = ChatSourcePreviewProjector()
        let result = projector.project([
            self.search(links.map { self.row($0) }),
            self.fetch(self.first, final: session),
            answer,
        ], context: context)[answer.id] ?? []
        #expect(context.basePath == mount.encoded)
        #expect(result.map(\.url.absoluteString) == [distinct, external, self.second])
    }

    @Test func `caps cards in citation order while keeping observed aliases for generic link suppression`() throws {
        let links = (1...10).map { "https://example.com/article-\($0)" }
        let answer = self.answer(links.map { "[link](\($0))" }.joined(separator: " "))
        var projector = ChatSourcePreviewProjector()
        let result = projector.project([
            self.search(links.map { self.row($0) }),
            self.fetch(links[0], final: self.second), answer,
        ])[answer.id] ?? []
        #expect(result.count == 8)
        #expect(result.first?.url.absoluteString == self.second)
        #expect(result.first?.represents(URL(string: links[0] + "#section")!) == true)
        #expect(try result.first?
            .represents(#require(URL(string: "https://github.com/example/project/issues/1"))) == false)
    }

    @Test(arguments: [
        "https://example.com",
        "https://EXAMPLE.com/",
        "https://example.com:443",
        "https://EXAMPLE.com:443/#section",
        "http://EXAMPLE.com:80",
    ])
    func `generic preview aliases match the projected source`(citation: String) throws {
        let markdown = "[Source](\(citation))"
        let answer = self.answer(markdown)
        var projector = ChatSourcePreviewProjector()
        let sources = projector.project([self.search([self.row(citation)]), answer])[answer.id] ?? []
        let source = try #require(sources.first)
        let genericPreview = try #require(chatFirstPreviewURL(in: markdown))
        #expect(source.represents(genericPreview))
        #expect(try !source.represents(#require(URL(string: "https://example.com:8443/"))))
        #expect(try !source.represents(#require(URL(string: "https://user:password@example.com/"))))
    }

    @Test func `refresh invalidates only changed transcript inputs and removes deleted sources`() {
        let answer = self.answer("[source](\(self.first))")
        let resultID = UUID()
        var projector = ChatSourcePreviewProjector()
        let original = self.tool(
            self.searchPayload([self.row(self.first, title: "Original")]),
            name: "web_search",
            id: resultID)
        #expect(projector.project([original, answer])[answer.id]?.first?.title == "Original")
        #expect(projector.project([original, answer])[answer.id]?.first?.title == "Original")
        let refreshed = self.tool(
            self.searchPayload([self.row(self.first, title: "Refreshed")]),
            name: "web_search",
            id: resultID)
        #expect(projector.project([refreshed, answer])[answer.id]?.first?.title == "Refreshed")
        #expect((projector.project([answer])[answer.id] ?? []).isEmpty)
    }

    @Test func `incremental projection matches a fresh projection and reuses unchanged replies`() throws {
        let session = "https://gateway.example.com/chat/main/session"
        let searchID = UUID()
        let search = { (title: String) in
            self.tool(
                self.searchPayload([self.row(self.first, title: title), self.row(self.second), self.row(session)]),
                name: "web_search",
                id: searchID)
        }
        let fetch = self.fetch(self.second, final: self.second, title: "Fetched")
        let answer = self.answer("[a](\(self.first)) [b](\(self.second)) [c](\(session))")
        let otherSearch = self.search([self.row(self.first, title: "Other run")], run: "other-run")
        let otherAnswer = OpenClawChatMessage(
            role: "assistant",
            content: [.init(type: "text", text: "[a](\(self.first))", mimeType: nil, fileName: nil, content: nil)],
            timestamp: 3, transcriptRunID: "other-run", stopReason: "stop", phase: "final_answer")
        let thirdSearch = self.search([self.row(self.second, title: "Third run")], run: "third-run")
        let thirdAnswer = OpenClawChatMessage(
            role: "assistant",
            content: [.init(type: "text", text: "[b](\(self.second))", mimeType: nil, fileName: nil, content: nil)],
            timestamp: 4, transcriptRunID: "third-run", stopReason: "stop", phase: "final_answer")
        let context = try OpenClawChatSourceContext(
            gatewayURL: #require(URL(string: "https://gateway.example.com/")), basePath: "", publicOrigin: nil)
        let original = [search("Original"), fetch, answer, otherSearch, otherAnswer]
        let steps: [(messages: [OpenClawChatMessage], context: OpenClawChatSourceContext?)] = [
            (original, nil),
            (original + [self.call("read")], nil),
            ([search("Edited"), fetch, answer, otherSearch, otherAnswer], nil),
            ([search("Edited"), answer, otherSearch, otherAnswer], nil),
            ([search("Edited"), answer, otherAnswer, otherSearch], nil),
            ([search("Edited"), answer, otherAnswer, otherSearch], context),
            ([search("Edited"), fetch, answer, otherSearch, otherAnswer], context),
            ([search("Edited"), fetch, otherSearch, otherAnswer], context),
            (original, nil),
            (original, context),
            (original + [thirdSearch, thirdAnswer], context),
        ]
        // Replies whose cards must be reused (true) or rebuilt (false) at a step.
        let reuse: [Int: [UUID: Bool]] = [
            1: [answer.id: true, otherAnswer.id: true],
            2: [answer.id: false, otherAnswer.id: true],
            9: [answer.id: false, otherAnswer.id: false],
            10: [answer.id: true, otherAnswer.id: true],
        ]
        var projector = ChatSourcePreviewProjector()
        var previous: [UUID: [ChatSourcePreview]] = [:]
        for (index, step) in steps.enumerated() {
            let incremental = projector.project(step.messages, context: step.context)
            var fresh = ChatSourcePreviewProjector()
            #expect(incremental == fresh.project(step.messages, context: step.context), "step \(index)")
            for (id, reused) in reuse[index] ?? [:] {
                let before = previous[id]?.withUnsafeBufferPointer(\.baseAddress)
                let after = incremental[id]?.withUnsafeBufferPointer(\.baseAddress)
                #expect(before != nil && after != nil && (before == after) == reused, "step \(index)")
            }
            previous = incremental
        }
    }

    @Test func `inline results and JSON result text retain invocation and canonical run ownership`() throws {
        let payload = self.searchPayload([self.row(self.first, snippet: "The <think> tag is literal source content.")])
        let answer = self.answer("[source](\(self.first))")
        let raw: [String: Any] = [
            "role": "assistant", "runId": "ignored-transport-run", "__openclaw": ["runId": self.runID],
            "content": [
                ["type": "toolCall", "id": "call", "name": "web_search", "arguments": [:]],
                ["type": "tool_result", "tool_use_id": "call", "details": payload],
            ],
        ]
        let inline = try JSONDecoder().decode(
            OpenClawChatMessage.self, from: JSONSerialization.data(withJSONObject: raw))
        let jsonText = try String(decoding: JSONSerialization.data(withJSONObject: payload), as: UTF8.self)
        let textResult = OpenClawChatMessage(
            role: "toolResult",
            content: [.init(type: "text", text: jsonText, mimeType: nil, fileName: nil, content: nil)],
            timestamp: 2, transcriptRunID: self.runID, toolName: "web_search")
        var projector = ChatSourcePreviewProjector()
        #expect(projector.project([inline, answer])[answer.id]?.first?.title == "Source title")
        #expect(projector.project([textResult, answer])[answer.id]?.first?.title == "Source title")
        #expect((projector.project([answer, inline])[answer.id] ?? []).isEmpty)
    }

    @Test func `unfinished replies never become previews and legacy whole-framed fields are read`() throws {
        let commentary = OpenClawChatMessage(
            role: "assistant",
            content: [.init(type: "text", text: "[source](\(self.first))", mimeType: nil, fileName: nil, content: nil)],
            timestamp: 3, transcriptRunID: self.runID, phase: "commentary")
        let answer = self.answer("[source](\(self.first))")
        let rows: [[String: Any]] = [["url": self.first, "title": "Unwrapped title", "snippet": "Unwrapped snippet"]]
        let result = self.search(rows)
        var projector = ChatSourcePreviewProjector()
        let previews = projector.project([result, commentary, answer])
        #expect(previews[commentary.id] == nil)
        #expect(previews[answer.id]?.first?.title == "Unwrapped title")
        #expect(previews[answer.id]?.first?.excerpt == "Unwrapped snippet")
        let jsonText = try String(
            decoding: JSONSerialization.data(withJSONObject: self.searchPayload(rows)), as: UTF8.self)
        let framedText = OpenClawChatMessage(
            role: "toolResult",
            content: [.init(
                type: "text", text: self.wrap(jsonText, name: "web_search"), mimeType: nil, fileName: nil,
                content: nil)],
            timestamp: 2, transcriptRunID: self.runID, toolName: "web_search")
        var wholeFrame = ChatSourcePreviewProjector()
        #expect(wholeFrame.project([framedText, answer])[answer.id]?.first?.title == "Unwrapped title")
        let clippedSnippet = self.wrap("Recorded snippet", name: "web_search")
            .components(separatedBy: "\n<<<END_")[0]
        let clipped = self.search([["url": self.first, "title": "Guide", "snippet": clippedSnippet]])
        var clippedProjector = ChatSourcePreviewProjector()
        #expect(clippedProjector.project([clipped, answer])[answer.id]?.first?.excerpt == nil)
    }

    @Test func `bare cited URLs retain reading order without using URLs inside code`() {
        let answer = self.answer("""
        `https://code.example.com/inline`
        ```text
        https://code.example.com/fenced
        ```
        Read \(self.second), followed by \(self.first)#section.
        """)
        var projector = ChatSourcePreviewProjector()
        let result = projector.project([
            self.search([
                self.row("https://code.example.com/inline"),
                self.row("https://code.example.com/fenced"),
                self.row(self.first), self.row(self.second),
            ]), answer,
        ])[answer.id] ?? []
        #expect(result.map(\.url.absoluteString) == [self.second, self.first])
    }

    @Test @MainActor func `Markdown citations across work preserve the intact envelope`() {
        let source = OpenClawChatMessage(role: "assistant", content: [
            .init(type: "text", text: "[First](\(self.first))"),
            .init(type: "toolCall", id: "call", name: "read"),
            .init(type: "tool_result", text: "Recorded", id: "call"),
            .init(type: "text", text: "[Second](\(self.second))"),
        ], timestamp: 3, transcriptRunID: self.runID, phase: "final_answer")
        let state = ChatSourcePreviewState()
        state.update([self.search([self.row(self.first), self.row(self.second)]), source])
        #expect(state.previews(for: source).count == 2)
        let cards = source.workPresentationParts.map { state.previews(for: $0).map(\.url.absoluteString) }
        #expect(cards == [[self.first, self.second]])
        #expect(source.workPresentationParts.map(\.content) == [source.content])
    }

    @Test @MainActor func `only messages with sources observe changes to live runs`() {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: TestChatTransport(historyResponses: []))
        defer { model.detachTransport() }
        let answer = self.answer("[Source](\(self.first))")
        let changes = Mutex(0)
        func observe() -> [ChatSourcePreview] {
            withObservationTracking {
                model.sourcePreviews(for: answer)
            } onChange: { changes.withLock { $0 += 1 } }
        }

        model.replaceMessages([answer])
        #expect(observe().isEmpty)
        model.updateActiveSessionRunIDs([self.runID])
        #expect(changes.withLock { $0 } == 0)
        model.replaceMessages([self.search([self.row(self.first)]), answer])
        #expect(changes.withLock { $0 } == 1)
        #expect(observe().isEmpty)
        model.retireTerminalRun(self.runID)
        #expect(changes.withLock { $0 } == 2)
        #expect(model.sourcePreviews(for: answer).first?.url.absoluteString == self.first)
    }

    @Test @MainActor func `split presentation scopes cards to its own citations`() {
        let source = OpenClawChatMessage(role: "assistant", content: [
            .init(type: "toolCall", id: "first-call", name: "read"),
            .init(type: "tool_result", text: "Recorded first", id: "first-call"),
            .init(type: "text", text: "Read \(self.first) and \(self.second)."),
            .init(type: "toolCall", id: "second-call", name: "read"),
            .init(type: "tool_result", text: "Recorded second", id: "second-call"),
        ], timestamp: 3, transcriptRunID: self.runID, phase: "final_answer")
        let state = ChatSourcePreviewState()
        state.update([self.search([self.row(self.first), self.row(self.second)]), source])
        #expect(state.previews(for: source).count == 2)
        let parts = source.workPresentationParts
        #expect(parts.count == 3)
        #expect(parts.map(\.presentationBlockIndex) == [0, 2, 3])
        let cards = parts.map { state.previews(for: $0).map(\.url.absoluteString) }
        #expect(cards == [[], [self.first, self.second], []])
    }

    @Test @MainActor func `split row cards follow each row's visible text across repeated renders`() {
        func split(_ text: String, id: UUID = UUID(), run: String? = nil) -> OpenClawChatMessage {
            OpenClawChatMessage(id: id, role: "assistant", content: [
                .init(type: "toolCall", id: "call", name: "read"),
                .init(type: "tool_result", text: "Recorded", id: "call"),
                .init(type: "text", text: text),
            ], timestamp: 3, transcriptRunID: run ?? self.runID, phase: "final_answer")
        }
        let state = ChatSourcePreviewState()
        let cited = split("Read \(self.first).")
        let uncited = split("Read \(self.first).", run: "other-run")
        let search = self.search([self.row(self.first), self.row(self.second)])
        state.update([search, cited, uncited])
        let render = { (messages: [OpenClawChatMessage]) in
            messages.flatMap(\.workPresentationParts).map { state.previews(for: $0).map(\.url.absoluteString) }
        }
        for _ in 0..<3 {
            #expect(render([cited, uncited]) == [[], [self.first], [], []])
        }

        let revised = split("Read \(self.second).", id: cited.id)
        #expect(render([revised]) == [[], []])
        state.update([search, revised])
        #expect(render([revised]) == [[], [self.second]])

        // Same row and content; each step changes one footer input of the visible text from the step before.
        func footer(_ stopReason: String?, cites url: String? = nil, ownsFooter: Bool = true) -> OpenClawChatMessage {
            var part = OpenClawChatMessage(
                id: cited.id, role: "assistant", content: [.init(type: "text", text: "")], timestamp: 3,
                transcriptRunID: self.runID, stopReason: stopReason, errorMessage: "See \(url ?? self.second).")
            part.presentationBlockIndex = 5
            part.presentationOwnsFooter = ownsFooter
            return part
        }
        let cards = { (part: OpenClawChatMessage) in state.previews(for: part).map(\.url.absoluteString) }
        #expect(cards(footer(nil)).isEmpty)
        #expect(cards(footer("error")) == [self.second])
        #expect(cards(footer("error", cites: self.first)).isEmpty)
        #expect(cards(footer("error")) == [self.second])
        #expect(cards(footer("error", ownsFooter: false)).isEmpty)
    }

    @Test @MainActor func `refresh keeps the current context and lands only a changed one`() async throws {
        let state = ChatSourcePreviewState()
        let gateway = try #require(URL(string: "https://gateway.example.com"))
        let current = OpenClawChatSourceContext(gatewayURL: gateway, basePath: "", automaticallyFetchFavicons: true)
        state.refresh { current }
        await waitForObservedState { state.context == current }

        let notified = Mutex(false)
        withObservationTracking { _ = state.context } onChange: { notified.withLock { $0 = true } }
        let gate = AsyncStream<Void>.makeStream()
        let returning = AsyncStream<Void>.makeStream()
        state.refresh {
            for await _ in gate.stream {
                break
            }
            returning.continuation.yield()
            return current
        }
        // Favicons keep their context while the refresh loads, and the same context lands as no change.
        #expect(state.context == current)
        gate.continuation.yield()
        var landed = returning.stream.makeAsyncIterator()
        _ = await landed.next()
        let didNotify = notified.withLock { $0 }
        #expect(state.context == current)
        #expect(!didNotify)

        let changed = OpenClawChatSourceContext(gatewayURL: gateway, basePath: "", automaticallyFetchFavicons: false)
        state.refresh { changed }
        await waitForObservedState { state.context == changed }
    }

    private func answer(_ text: String) -> OpenClawChatMessage {
        OpenClawChatMessage(
            role: "assistant", content: [.init(type: "text", text: text, mimeType: nil, fileName: nil, content: nil)],
            timestamp: 3, transcriptRunID: self.runID, stopReason: "stop", phase: "final_answer")
    }

    private func call(_ name: String) -> OpenClawChatMessage {
        OpenClawChatMessage(
            role: "assistant", content: [.init(
                type: "toolCall", text: nil, mimeType: nil, fileName: nil, content: nil,
                id: "call", name: name, arguments: AnyCodable([:]))],
            timestamp: 1, transcriptRunID: self.runID)
    }

    private func tool(
        _ payload: [String: Any], name: String, error: Bool = false,
        run: String? = nil, id: UUID = UUID()) -> OpenClawChatMessage
    {
        OpenClawChatMessage(
            id: id, role: "toolResult", content: [], timestamp: 2, transcriptRunID: run ?? self.runID,
            toolCallId: "call", toolName: name, details: AnyCodable(payload), isError: error)
    }

    private func search(_ rows: [[String: Any]], run: String? = nil) -> OpenClawChatMessage {
        self.tool(self.searchPayload(rows), name: "web_search", run: run)
    }

    private func searchPayload(_ rows: [[String: Any]]) -> [String: Any] {
        ["kind": "results", "results": rows]
    }

    private func row(
        _ url: String,
        title: String = "Source title",
        snippet: String = "Recorded snippet") -> [String: Any]
    {
        ["url": url, "title": title, "snippet": snippet]
    }

    private func fetch(
        _ url: String, final: String, status: Int = 200, title: String = "Page title",
        text: String = "", spill: String? = nil) -> OpenClawChatMessage
    {
        var payload: [String: Any] = [
            "url": url, "finalUrl": final, "status": status, "title": title, "text": text,
        ]
        if let spill { payload["spill"] = ["path": spill] }
        return self.tool(payload, name: "web_fetch")
    }

    private func wrap(_ text: String, name: String) -> String {
        """
        <<<EXTERNAL_UNTRUSTED_CONTENT id="0123456789abcdef">>>
        Source: \(name == "web_search" ? "Web Search" : "Web Fetch")
        ---
        \(text)
        <<<END_EXTERNAL_UNTRUSTED_CONTENT id="0123456789abcdef">>>
        """
    }
}
