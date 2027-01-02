import Combine
import Observation
import OpenClawKit
import SwiftUI
import Synchronization
import XCTest
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
final class ChatHistoryProjectionTests: XCTestCase {
    func testProjectedPluginViewsStayOutsideHiddenToolActivity() throws {
        let model = self.model()
        defer { model.detachTransport() }
        let messages = try JSONDecoder().decode([OpenClawChatMessage].self, from: Data(#"""
        [
          {"role":"assistant","content":[{"type":"toolCall","id":"one","name":"weather"}],"__openclaw":{"runId":"r"}},
          {"role":"toolResult","toolCallId":"one","toolName":"weather","content":"Trail forecast","details":{
            "pluginView":{"type":"plugin_view","pluginId":"trail","viewId":"forecast","version":1,
            "toolCallId":"one","toolName":"weather","summary":"Trail forecast","payload":{"title":"Not a label"}}},
            "__openclaw":{"runId":"r"}},
          {"role":"assistant","content":"Hike Saturday.","__openclaw":{"runId":"r"}}
        ]
        """#.utf8))
        model.replaceMessages(messages)
        func views() -> [ChatTranscriptRow.PluginViews.Item] {
            self.checked(self.inputs(model, options: [])).rows.flatMap { row -> [ChatTranscriptRow.PluginViews.Item] in
                guard case let .pluginViews(views) = row else { return [] }
                return views.items
            }
        }
        XCTAssertEqual(views().map(\.title), ["forecast"])
        XCTAssertEqual(views().map(\.summary), ["Trail forecast"])
        var result = messages[1]
        model.replaceMessages([result, messages[2]])
        XCTAssertEqual(views().map(\.title), ["forecast"])
        result.isError = true
        model.replaceMessages([result])
        XCTAssertTrue(views().isEmpty)
        result.isError = false
        result.toolCallId = "different"
        model.replaceMessages([result])
        XCTAssertTrue(views().isEmpty)
        result.role = "user"
        result.toolCallId = "one"
        model.replaceMessages([result])
        XCTAssertTrue(views().isEmpty)
    }

    func testMCPConnectActionsFollowTheReplyWithToolActivityHidden() throws {
        let model = self.model()
        defer { model.detachTransport() }
        let messages = try JSONDecoder().decode([OpenClawChatMessage].self, from: Data(#"""
        [{"role":"user","content":"Look up tasks.","__openclaw":{"runId":"one"}},
         {"role":"assistant","stopReason":"toolUse","__openclaw":{"runId":"one"},"content":[
           {"type":"toolCall","name":"connect","id":"task"}]},
         {"role":"toolResult","toolCallId":"task","__openclaw":{"runId":"one"},"content":"Connect",
          "details":{"mcpConnect":{"serverName":"Tasks","authorizationUrl":"https://old.example.test"}}},
         {"role":"assistant","stopReason":"toolUse","__openclaw":{"runId":"one"},"content":[
           {"type":"tool_result","details":{"mcpConnect":{"serverName":"Tasks",
            "authorizationUrl":"https://login.example.test:8443/auth?state=sample"}}},
           {"type":"tool_result","details":{"mcpConnect":{"serverName":"Docs",
            "authorizationUrl":"https://docs.example.test/auth"}}}]},
         {"role":"assistant","content":"Another reply.","__openclaw":{"runId":"two"}},
         {"role":"assistant","content":"Please sign in.","stopReason":"stop","__openclaw":{"runId":"one"}}]
        """#.utf8))
        model.messages = Array(messages.dropLast())
        let before = self.checked(self.inputs(model, options: []))
        XCTAssertTrue(before.rows.compactMap(\.workMessage).allSatisfy(\.presentationMCPConnectActions.isEmpty))
        model.messages = messages
        let reply = self.checked(self.inputs(model, options: []))
        let actions = try XCTUnwrap(reply.rows.last?.workMessage?.presentationMCPConnectActions)
        XCTAssertEqual(actions.map(\.serverName), ["Tasks", "Docs"])
        XCTAssertEqual(actions.map(\.domain), ["login.example.test:8443", "docs.example.test"])
        XCTAssertEqual(
            actions.first?.authorizationURL.absoluteString,
            "https://login.example.test:8443/auth?state=sample")
        XCTAssertTrue(reply.rows.dropLast().compactMap(\.workMessage)
            .allSatisfy(\.presentationMCPConnectActions.isEmpty))
        XCTAssertTrue(model.messages.allSatisfy(\.presentationMCPConnectActions.isEmpty))
    }

    func testMCPConnectRejectsUnrelatedMessagesAndInvalidDestinations() throws {
        let messages = try JSONDecoder().decode([OpenClawChatMessage].self, from: Data(#"""
        [{"role":"toolResult","content":"Connect","details":{"mcpConnect":{
           "serverName":"Old","authorizationUrl":"https://old.example.test"}}},
         {"role":"user","content":"New turn"},
         {"role":"assistant","content":[{"type":"text","text":"Hello","details":{"mcpConnect":{
           "serverName":"Unrelated","authorizationUrl":"https://text.example.test"}}},
           {"type":"tool_result","details":{"mcpConnect":{"serverName":"A","authorizationUrl":"openclaw://chat"}}},
           {"type":"tool_result","details":{"mcpConnect":{"serverName":"B","authorizationUrl":"https://user@host.test"}}},
           {"type":"tool_result","details":{"mcpConnect":{"serverName":" ","authorizationUrl":"https://host.test"}}}]}]
        """#.utf8))
        var rows = ChatTranscriptRow.build(from: messages)
        ChatMCPConnectAction.attach(to: &rows)
        XCTAssertTrue(rows.compactMap(\.workMessage).allSatisfy(\.presentationMCPConnectActions.isEmpty))
    }

    func testSessionResetFitsTheSameSingleCaptionAsCompaction() {
        func height(_ kind: ChatTranscriptRow.HistoryDividerKind) -> CGFloat {
            let row = ChatHistoryDividerRow(divider: .init(
                id: UUID(), kind: kind, savedTokens: nil, timestamp: nil))
            let host = UIHostingController(rootView: row.dynamicTypeSize(.large))
            return host.sizeThatFits(in: CGSize(width: 320, height: 500)).height
        }

        XCTAssertEqual(height(.reset), height(.compaction), accuracy: 1)
    }

    func testConsecutiveForwardedMessagesNameTheirChatOnce() throws {
        func forwarded(_ key: String) throws -> OpenClawChatMessage {
            try JSONDecoder().decode(OpenClawChatMessage.self, from: Data("""
            {"role":"assistant","content":"Update","provenance":{"kind":"inter_session","sourceTool":"sessions_send"},\
            "senderSession":{"sessionKey":"\(key)","label":"Field notes"}}
            """.utf8))
        }
        let run = try (0..<3).map { _ in try forwarded("agent:main:field") }
        let other = try forwarded("agent:other:field"), resumed = try forwarded("agent:main:field")
        let ordinary = OpenClawChatMessage(
            role: "assistant",
            content: [.init(type: "text", text: "Reply")],
            timestamp: nil)
        var media = try forwarded("agent:main:field")
        media.content = [.init(type: "image", mimeType: "image/png")]
        let messages = run + [other, resumed, media, ordinary]
        let placements = ChatForwardedRuns.placements(in: messages.map(ChatTranscriptRow.message))
        XCTAssertEqual(
            messages.map { placements[$0.presentationID]?.showsSource },
            [true, false, false, true, true, nil, nil])
    }

    func testForwardedMessageFoldsOnlyWhenItHidesSeveralLines() {
        XCTAssertNil(ChatUserMessageDisclosurePolicy.forwardedPreview("The north trail is open again."))
        XCTAssertNil(ChatUserMessageDisclosurePolicy.forwardedPreview("One\nTwo\nThree\nFour\nFive"))
        for text in [(1...8).map { "- Stop \($0)" }.joined(separator: "\n"), String(repeating: "Trail ", count: 60)] {
            XCTAssertEqual(ChatUserMessageDisclosurePolicy.forwardedPreview(text), text)
        }
        let long = String(repeating: "Trail ", count: 600)
        XCTAssertEqual(
            ChatUserMessageDisclosurePolicy.forwardedPreview(long),
            String(long.prefix(700)).trimmingCharacters(in: .whitespaces))
    }

    func testLongUserMessageKeepsTheTextOfItsLastVisibleLine() {
        XCTAssertNil(ChatUserMessageDisclosurePolicy.collapsedPreview(String(repeating: "a", count: 700)))
        let long = String(repeating: "Trail ", count: 200) + "end"
        XCTAssertEqual(ChatUserMessageDisclosurePolicy.collapsedPreview(long), long)
        let list = (1...30).map { "- Stop \($0)" }
        XCTAssertEqual(
            ChatUserMessageDisclosurePolicy.collapsedPreview(list.joined(separator: "\n")),
            list.prefix(13).joined(separator: "\n"))
    }

    func testWorkReplyClassificationPreservesVisibleText() {
        let cases: [([OpenClawChatMessageContent], Bool)] = [
            ([.init(type: "text", text: " Answer ")], true),
            ([.init(type: "text", text: " \t\u{00A0}"), .init(type: "thinking", thinking: "Private")], false),
            ([.init(type: "text", text: "<think>Private</think>")], false),
            ([.init(type: "text", text: "<think>Private</think><final>Answer</final>")], true),
            ([.init(type: "text", text: "<think>Private"), .init(type: "text", text: "Still hidden</think>")], false),
            ([.init(type: "text", text: "<think>Private</think>"), .init(type: "text", text: "Answer")], true),
            ([.init(type: "text", text: "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\nPrivate")], false),
        ]
        for (content, expected) in cases {
            let message = OpenClawChatMessage(role: "assistant", content: content, timestamp: nil)
            XCTAssertEqual(message.hasWorkReplyContent, expected)
            XCTAssertEqual(message.hasWorkReplyContent, ChatMessageVisibleText.hasVisibleText(in: message))
        }

        let failed = OpenClawChatMessage(
            role: "assistant",
            content: [],
            timestamp: nil,
            stopReason: "error",
            errorMessage: "Synthetic failure")
        XCTAssertTrue(failed.hasWorkReplyContent)
        XCTAssertEqual(ChatMessageVisibleText.visibleText(in: failed), "Synthetic failure")
    }

    func testForwardedSourceUsesProjectedSessionNotMessageText() throws {
        let model = self.model()
        defer { model.detachTransport() }
        func message(_ metadata: String) throws -> OpenClawChatMessage {
            try JSONDecoder().decode(OpenClawChatMessage.self, from: Data("""
            {"role":"assistant","content":"From Field notes","senderLabel":"Forwarded from main",\
            \(metadata)}
            """.utf8))
        }
        let ordinary = try message(#""stopReason":"stop""#)
        XCTAssertNil(model.forwardedSource(for: ordinary))
        let legacy = try message("""
        "provenance":{"kind":"inter_session","sourceTool":"sessions_send"},\
        "senderSession":{"sessionKey":"legacy-room","label":"Field notes"}
        """)
        XCTAssertEqual(model.forwardedSource(for: legacy), ChatForwardedSource(name: "Field notes", link: nil))
        let unnamed = try message(#""provenance":{"kind":"inter_session","sourceTool":"sessions_send"}"#)
        XCTAssertEqual(model.forwardedSource(for: unnamed), ChatForwardedSource(name: nil, link: nil))

        model.agentCatalog = .init(defaultId: "main", agents: [.init(id: "scout", name: "Trail Scout")])
        for (tool, key) in [("sessions_spawn", "global"), ("sessions_create", "agent:scout:main")] {
            let opening = try JSONDecoder().decode(OpenClawChatMessage.self, from: Data("""
            {"role":"user","content":"Check the trail","__openclaw":{"senderId":"agent:scout"},
            "provenance":{"kind":"inter_session","sourceTool":"\(tool)","sourceSessionKey":"\(key)"}}
            """.utf8))
            let peers = ChatPeerAuthorship.placements(in: [.message(opening)], model: model)
            XCTAssertNil(opening.chatSender)
            XCTAssertEqual(peers[opening.presentationID]?.author.name, "Trail Scout")
            model.setReplyTarget(opening, assistantName: "Molty")
            XCTAssertEqual(model.replyTarget?.senderLabel, "Trail Scout")
            let people = try ["Alex", "Blair"].map { name in
                try JSONDecoder().decode(OpenClawChatMessage.self, from: Data("""
                {"role":"user","content":"Hello","senderLabel":"\(name)"}
                """.utf8))
            }
            let lines = ChatReplyAttribution.lines(in: ([opening, ordinary] + people).map(ChatTranscriptRow.message))
            XCTAssertEqual(lines[ordinary.presentationID]?.targetID, opening.presentationID)
            XCTAssertEqual(lines[ordinary.presentationID]?.avatar, .agent("scout"))
        }
    }

    func testForwardedSourceResolvesRosterTitleWithoutChangingTheLink() throws {
        let model = self.model()
        defer { model.detachTransport() }
        let key = "agent:main:café"
        let forwarded = try JSONDecoder().decode(OpenClawChatMessage.self, from: Data("""
        {"role":"assistant","content":"Update","provenance":{"kind":"inter_session","sourceTool":"sessions_send"},\
        "senderSession":{"sessionKey":"\(key)","agentId":"main"}}
        """.utf8))
        let link = try XCTUnwrap(model.forwardedSource(for: forwarded)?.link)
        XCTAssertEqual(link.reference, .key(key))
        model.sessions = [OpenClawChatSessionEntry(key: key, displayName: "Field notes")]
        XCTAssertEqual(model.forwardedSource(for: forwarded), ChatForwardedSource(name: "Field notes", link: link))
    }

    func testForwardedOriginDistinguishesScheduledRunsAndKeepsTheMessageAuthor() throws {
        let model = self.model()
        defer { model.detachTransport() }
        let key = "agent:main:cron:daily:run:today"
        func row(_ metadata: String, role: String = "assistant") throws -> OpenClawChatMessage {
            try JSONDecoder().decode(OpenClawChatMessage.self, from: Data("""
            {"role":"\(role)","content":"Two reviews are ready.",\(metadata)}
            """.utf8))
        }
        let sender = #""senderSession":{"sessionKey":"\#(key)","label":"Morning digest"}"#
        let cron = try row("""
        \(sender),"provenance":{"kind":"internal_system","sourceTool":"cron","jobId":"daily","runId":"today",\
        "sourceSessionKey":"\(key)"}
        """)
        let source = try XCTUnwrap(model.forwardedSource(for: cron))
        XCTAssertTrue(source.isAutomation)
        XCTAssertEqual(source.name, "Morning digest")
        XCTAssertEqual(source.link?.reference, .key(key))
        let trigger = "agent:main:cron:daily:trigger"
        let bare = try row(#""senderSession":{"sessionKey":"\#(trigger)","agentId":"main"}"#)
        let origin = try XCTUnwrap(model.forwardedSource(for: bare))
        XCTAssertTrue(origin.isAutomation)
        XCTAssertNil(origin.name)
        XCTAssertEqual(origin.automationID, "daily")
        XCTAssertEqual(origin.link?.reference, .key(trigger))
        model.sessions = [OpenClawChatSessionEntry(key: trigger, displayName: "Morning digest")]
        XCTAssertEqual(model.forwardedSource(for: bare)?.name, "Morning digest")
        let incomplete = try row(#""provenance":{"kind":"internal_system","sourceTool":"cron"}"#)
        XCTAssertNil(model.forwardedSource(for: incomplete))
        let person = try row(sender, role: "user")
        XCTAssertEqual(model.forwardedSource(for: person)?.name, "Morning digest")
        XCTAssertEqual(person.role, "user")
        XCTAssertFalse(person.isForwardedTurnBoundary)
    }

    func testDirectScheduledResultKeepsItsClockWithoutInventingALink() throws {
        let model = self.model()
        defer { model.detachTransport() }
        func message(_ metadata: String) throws -> OpenClawChatMessage {
            try JSONDecoder().decode(OpenClawChatMessage.self, from: Data("""
            {"role":"assistant","content":"Done","openclawAutomation":\(metadata)}
            """.utf8))
        }
        let direct = try message(#"{"kind":"cron","jobId":"daily","runId":"run"}"#)
        let cached = try JSONDecoder().decode(OpenClawChatMessage.self, from: JSONEncoder().encode(direct))
        let expected = ChatForwardedSource(name: nil, link: nil, isAutomation: true, automationID: "daily")
        XCTAssertEqual(model.forwardedSource(for: direct), expected)
        XCTAssertEqual(model.forwardedSource(for: cached), expected)
        XCTAssertNil(try model.forwardedSource(for: message(#"{"kind":"cron","jobId":"daily"}"#)))
        XCTAssertNil(try model.forwardedSource(for: message(#"{"kind":"cron","jobId":" ","runId":"run"}"#)))
        let old = try JSONDecoder().decode(OpenClawChatMessage.self, from: Data("""
        {"role":"assistant","content":"Done","provenance":{"kind":"inter_session","sourceTool":"sessions_send"}}
        """.utf8))
        XCTAssertEqual(model.forwardedSource(for: old), ChatForwardedSource(name: nil, link: nil))
    }

    func testForwardedAccessRefreshesOnlyForMatchingOrUnscopedSharingChanges() throws {
        let model = self.model()
        defer { model.detachTransport() }
        let key = "agent:other:source"
        let link = try XCTUnwrap(OpenClawChatSessionLink.key(key))
        let source = ChatForwardedSource(name: nil, link: link)
        var count = 0
        let observation = model.forwardedSharingChanges.sink { changedKey in
            if source.needsAccessRefresh(for: changedKey) { count += 1 }
        }
        defer { observation.cancel() }
        model.handleTransportEvent(.sessionsChanged(.init(sessionKey: key, reason: "message")))
        model.handleTransportEvent(.sessionsChanged(.init(sessionKey: "agent:other:unrelated", reason: "sharing")))
        XCTAssertEqual(count, 0)
        model.handleTransportEvent(.sessionsChanged(.init(sessionKey: key, reason: "sharing")))
        XCTAssertEqual(count, 1)
        model.handleTransportEvent(.sessionsChanged(.init(sessionKey: nil, reason: "sharing")))
        XCTAssertEqual(count, 2)
        XCTAssertFalse(ChatForwardedSource(name: nil, link: nil).needsAccessRefresh(for: nil))
    }

    func testHistoryReplayOnlyPublishesChangedNarration() {
        let model = self.model()
        defer { model.detachTransport() }
        let runID = "replayed-run"
        model.messages = [.init(
            role: "assistant",
            content: [.init(type: "text", text: "Saved")],
            timestamp: 0,
            transcriptRunID: runID,
            phase: "commentary",
            streamFallback: .init(source: "segment", itemId: "saved", runId: runID))]

        func item(_ id: String, _ seq: Int, _ text: String) -> OpenClawAgentEventPayload {
            .init(runId: runID, seq: seq, stream: "item", ts: seq, data: [
                "kind": .init("preamble"), "itemId": .init(id), "phase": .init("end"), "progressText": .init(text),
            ])
        }
        func replay(_ events: [OpenClawAgentEventPayload]) -> UInt64 {
            let before = model.timelineRevision
            model.applyInFlightRunSnapshot(.init(
                sessionKey: "main",
                sessionId: nil,
                messages: [],
                thinkingLevel: nil,
                inFlightRun: .init(runId: runID, text: "", events: events)), for: model.beginHistoryRequest())
            return model.timelineRevision - before
        }

        _ = replay([])
        let first = item("live", 2, "First")
        XCTAssertEqual(replay([first]), 1)
        let rowIDs = model.transcriptMessages.map(\.id)
        let narrationChanged = Mutex(false)
        withObservationTracking { _ = model.narration } onChange: { narrationChanged.withLock { $0 = true } }
        XCTAssertEqual(replay([item("saved", 7, "Older copy"), first, item("live", 1, "Stale")]), 0)
        XCTAssertFalse(narrationChanged.withLock { $0 })
        XCTAssertEqual(model.transcriptMessages.map(\.id), rowIDs)
        XCTAssertEqual(model.transcriptMessages.map(\.rawText), ["Saved", "First"])

        XCTAssertEqual(replay([item("live", 3, "")]), 1)
        XCTAssertTrue(narrationChanged.withLock { $0 })
        XCTAssertEqual(replay([first]), 0)
        XCTAssertEqual(model.transcriptMessages.map(\.rawText), ["Saved"])
    }

    private typealias Projection = ChatTranscriptPresentation
    private lazy var history = Projection.History()

    private func model() -> OpenClawChatViewModel {
        OpenClawChatViewModel(sessionKey: "main", transport: LocalFixtureChatTransport(fixture: .appleReviewDemo))
    }

    private func inputs(
        _ model: OpenClawChatViewModel,
        options: OpenClawChatDisplayOptions = .assistantTrace,
        search: Bool = false,
        collapse: Bool = true) -> Projection.Inputs
    {
        let visibleTail = model.liveAssistantTextShape.map {
            AssistantTextParser.hasVisibleContent(in: $0, includeThinking: options.contains(.reasoning))
        } ?? false
        return Projection.Inputs(
            model.transcriptMessages,
            model: model,
            displayOptions: options,
            searchActive: search,
            collapsesWork: collapse,
            streamingTextRunID: visibleTail ? model.streamingAssistantRunID : nil)
    }

    /// Project from scratch and through the same reader. Inspection and footers can change even
    /// when the same row IDs remain on screen.
    private func checked(
        _ inputs: Projection.Inputs, file: StaticString = #filePath, line: UInt = #line) -> Projection
    {
        let fresh = inputs.project()
        let actual = self.history.project(inputs)
        XCTAssertEqual(actual.rows, fresh.rows, file: file, line: line)
        XCTAssertEqual(actual.inspectionRows, fresh.inspectionRows, file: file, line: line)
        XCTAssertEqual(actual.metadata, fresh.metadata, file: file, line: line)
        XCTAssertEqual(actual.repeats, fresh.repeats, file: file, line: line)
        XCTAssertEqual(actual.narratedStretch?.run, fresh.narratedStretch?.run, file: file, line: line)
        XCTAssertEqual(actual.narratedStretch?.messages, fresh.narratedStretch?.messages, file: file, line: line)
        return actual
    }

    func testHistoricalTextRowRebuildsForEditedTextAndNewSession() {
        let model = self.model()
        defer { model.detachTransport() }
        let original = OpenClawChatMessage(
            role: "assistant", content: [.init(type: "text", text: "Before")], timestamp: 1)
        func inputs(_ message: OpenClawChatMessage, generation: UInt64 = 0) -> ChatHistoricalTextRowInputs {
            ChatHistoricalTextRowInputs(
                scope: .init(
                    modelID: ObjectIdentifier(model),
                    sessionTarget: model.currentSessionTarget,
                    sessionGeneration: generation),
                message: message,
                metadata: nil,
                sources: [],
                calls: [],
                reply: nil,
                forwarded: nil,
                expanded: false,
                tokens: nil,
                variant: .standard,
                options: [],
                footerState: nil,
                speech: nil,
                onboarding: false,
                showsComposer: true,
                assistantName: nil)
        }
        XCTAssertTrue(ChatHistoricalTextRowInputs.accepts(original))
        XCTAssertEqual(inputs(original), inputs(original))
        var edited = original
        edited.content = [.init(type: "text", text: "After")]
        XCTAssertEqual(edited.id, original.id)
        XCTAssertNotEqual(inputs(edited), inputs(original))
        XCTAssertNotEqual(inputs(original, generation: 1), inputs(original))
        edited.presentationBlockIndex = 0
        XCTAssertFalse(ChatHistoricalTextRowInputs.accepts(edited))
        edited = original
        edited.content.append(.init(type: "image"))
        XCTAssertFalse(ChatHistoricalTextRowInputs.accepts(edited))
    }

    func testReturningToCLIRunKeepsSavedNotesOutOfLiveReply() async throws {
        let history = try JSONDecoder().decode(OpenClawChatHistoryPayload.self, from: Data(#"""
        {"sessionKey":"main","messages":[
          {"role":"user","content":"Check the trip"},
          {"role":"assistant","content":[{"type":"text","text":"Checking trains. "}],
           "__openclaw":{"runId":"route","importedFrom":"claude-cli"}},
          {"role":"assistant","content":[{"type":"toolCall","id":"map","name":"read"}]},
          {"role":"assistant","content":"Reading the map","__openclaw":{"runId":"route","importedFrom":"claude-cli"}}
        ],"inFlightRun":{"runId":"route","text":"","textFromMessage":[1,3]}}
        """#.utf8))
        let text = "Checking trains. \n\nReading the map\n\nArriving at noon"
        let decoded = await OpenClawChatViewModel.decodeMessages(history.messages ?? [])
        enum HistoryArrival: CaseIterable { case cached, beforeReply, afterReply, afterTools, partialCache }
        for arrival in HistoryArrival.allCases {
            let model = self.model()
            defer { model.detachTransport() }
            if arrival == .cached { model.paintCachedTranscript(decoded, session: model.currentSessionSnapshot()) }
            if arrival == .partialCache {
                model.paintCachedTranscript(Array(decoded.prefix(2)), session: model.currentSessionSnapshot())
            }
            let request = model.beginHistoryRequest()
            if arrival == .beforeReply {
                model.applyInFlightRunSnapshot(history, for: request)
            } else {
                model.handleTransportEvent(.chat(.init(
                    runId: "route", sessionKey: "main", state: "delta",
                    message: .init(["role": "assistant", "content": text]), errorMessage: nil)))
                if arrival == .cached { XCTAssertEqual(model.streamingAssistantText, "Arriving at noon") }
            }
            model.handleTransportEvent(.agent(.init(runId: "route", seq: 5, stream: "assistant", ts: 5, data: [
                "itemId": .init("cli-assistant:route"), "text": .init(text),
            ])))
            if arrival == .afterTools || arrival == .partialCache {
                model.handleTransportEvent(.agent(.init(runId: "route", seq: 6, stream: "tool", ts: 6, data: [
                    "phase": .init("start"), "name": .init("read"), "toolCallId": .init("schedule"),
                ])))
                model.handleTransportEvent(.agent(.init(runId: "route", seq: 7, stream: "assistant", ts: 7, data: [
                    "itemId": .init("cli-assistant:route"), "text": .init(text + "\n\nChecking fares"),
                ])))
                model.handleTransportEvent(.agent(.init(runId: "route", seq: 8, stream: "tool", ts: 8, data: [
                    "phase": .init("start"), "name": .init("read"), "toolCallId": .init("fares"),
                ])))
                XCTAssertTrue(model.applyHistoryPayload(
                    history, for: request, preservingOptimisticLocalMessages: false, decodedMessages: decoded))
                XCTAssertEqual(
                    model.transcriptMessages.filter { $0.role == "assistant" }.map(\.rawText).filter { !$0.isEmpty },
                    ["Checking trains.", "Reading the map", "Arriving at noon", "Checking fares"])
                continue
            }
            if arrival == .afterReply { model.applyInFlightRunSnapshot(history, for: request) }
            model.flushPendingStreamingAssistantDisplay()
            XCTAssertEqual(model.displayedStreamingAssistantText, "Arriving at noon")
        }
    }

    func testStreamingWordsStayInTailUntilToolSealsNarration() throws {
        let model = self.model()
        defer { model.detachTransport() }
        let user = OpenClawChatMessage(
            role: "user", content: [.init(type: "text", text: "Check the map")], timestamp: 1, transcriptRunID: "route")
        model.replaceMessages([user])
        model.handleTransportEvent(.chat(.init(
            runId: "route", sessionKey: "main", state: "delta", message: nil, errorMessage: nil)))
        func words(_ text: String, _ seq: Int) {
            model.handleTransportEvent(.agent(.init(runId: "route", seq: seq, stream: "assistant", ts: seq, data: [
                "itemId": .init("cli-assistant:route"), "text": .init(text),
            ])))
            model.flushPendingStreamingAssistantDisplay()
        }
        words("Opening", 2)
        let first = self.inputs(model)
        XCTAssertEqual(self.checked(first).rows.map(\.id), [user.id])
        words("Opening the map", 3)
        XCTAssertEqual(model.displayedStreamingAssistantText, "Opening the map")
        let grown = self.inputs(model)
        XCTAssertEqual(grown, first, "More words in the same tail are not new historical input")
        XCTAssertEqual(self.checked(grown).inspectionRows.map(\.id), [user.id])

        model.handleTransportEvent(.agent(.init(runId: "route", seq: 4, stream: "tool", ts: 4, data: [
            "phase": .init("start"), "name": .init("read"), "toolCallId": .init("map"),
        ])))
        let sealed = self.checked(self.inputs(model))
        let callID = try XCTUnwrap(model.toolActivities.first?.presentationID)
        XCTAssertEqual(
            sealed.inspectionRows.compactMap(\.workMessage).map { ChatMessageVisibleText.visibleText(in: $0) },
            ["Check the map", "Opening the map", ""])
        XCTAssertEqual(sealed.inspectionRows.last?.id, callID)
        XCTAssertEqual(sealed.narratedStretch?.messages, [callID])
        words("Opening the map\n\nThe route", 5)
        let running = self.inputs(model)
        XCTAssertEqual(model.displayedStreamingAssistantText, "The route")
        XCTAssertFalse(self.checked(running).rows.contains { $0.id == callID })
        model.handleTransportEvent(.agent(.init(runId: "route", seq: 6, stream: "tool", ts: 6, data: [
            "phase": .init("result"), "name": .init("read"), "toolCallId": .init("map"), "result": .init("Found it"),
        ])))
        let completed = self.checked(self.inputs(model))
        XCTAssertNil(completed.narratedStretch)
        XCTAssertEqual(completed.rows.map(\.id), sealed.inspectionRows.map(\.id), "The completed call keeps its place")
        model.handleTransportEvent(.chat(.init(
            runId: "route",
            sessionKey: "main",
            state: "final",
            message: .init(["role": "assistant", "content": "The route is ready."]),
            errorMessage: nil)))
        let settled = self.checked(self.inputs(model))
        let answer = try XCTUnwrap(settled.rows.last?.workMessage)
        XCTAssertEqual(ChatMessageVisibleText.visibleText(in: answer), "The route is ready.")
        XCTAssertTrue(answer.hasWorkReplyContent)
        XCTAssertEqual(answer.workRunID, "route")
    }

    func testNestedToolsGroupWithTheReplyAfterAProjectMove() async throws {
        let model = self.model()
        defer { model.detachTransport() }
        let wire = try CommandStretchFixture.openAI.history(finished: true)
        let history = await OpenClawChatViewModel.decodeMessages(wire)
        let request = OpenClawChatMessage(
            role: "user", content: [.init(type: "text", text: "Move and check")], timestamp: 1,
            idempotencyKey: "move:user")
        let move = OpenClawChatMessage(
            role: "custom", content: [], timestamp: 2, details: .init(["projectName": "Juniper"]),
            customType: "openclaw.project-move")
        model.replaceMessages([request, move] + history.dropFirst())

        let transcript = self.checked(self.inputs(model))
        guard case let .completedWork(work)? = transcript.rows.dropFirst(2).first else {
            return XCTFail("Expected one disclosure after the project move")
        }
        let answer = try XCTUnwrap(history.last)
        XCTAssertEqual(transcript.rows.map(\.id), [request.id, move.id, work.id, answer.id])
        XCTAssertEqual(transcript.toolItems(in: work.messages, live: []).count, 8)
    }

    func testToolsGroupAfterNarrationWhenANestedTurnEndsWithoutAReply() throws {
        let model = self.model()
        defer { model.detachTransport() }
        let history = try JSONDecoder().decode([OpenClawChatMessage].self, from: Data(#"""
        [
          {"role":"user","content":"Check the trail map.","__openclaw":{"runId":"r",
           "senderIdentity":{"type":"profile","id":"alex"},"senderName":"Alex"}},
          {"role":"assistant","provider":"anthropic","model":"sample","stopReason":"toolUse",
           "__openclaw":{"id":"narration","runId":"r"},"content":[
            {"type":"text","text":"I’ll stop the watcher first."},
            {"type":"thinking","thinking":"The map may be stale."},
            {"type":"toolCall","id":"stop","name":"process","arguments":{"action":"kill","sessionId":"sample"}},
            {"type":"toolCall","id":"wait","name":"exec","arguments":{"command":"sleep 1"}}]},
          {"role":"toolResult","toolCallId":"stop","toolName":"process","content":"Stopped","__openclaw":{"runId":"r"}},
          {"role":"toolResult","toolCallId":"wait","toolName":"exec","content":"Done","__openclaw":{"runId":"r"}},
          {"role":"assistant","__openclaw":{"runId":"r"},"content":[{"type":"thinking","thinking":"Check the map."}]},
          {"role":"assistant","__openclaw":{"runId":"r"},"content":"<think>Check the labels.</think>"},
          {"role":"assistant","provider":"anthropic","model":"sample","stopReason":"toolUse",
           "__openclaw":{"runId":"r"},"content":[
            {"type":"thinking","thinking":""},{"type":"text","text":"<think>List the sections.</think>"},
            {"type":"toolCall","id":"view","name":"exec","arguments":{"command":"ls"}}]},
          {"role":"toolResult","toolCallId":"view","toolName":"exec","content":"Done","__openclaw":{"runId":"r"}},
          {"role":"assistant","provider":"anthropic","model":"sample","stopReason":"toolUse",
           "__openclaw":{"runId":"r"},"content":[
            {"type":"toolCall","id":"outer","name":"dispatch_action","arguments":{"id":"sessions_send"}}]},
          {"role":"custom","customType":"openclaw.nested-tool.v1","display":true,"__openclaw":{"runId":"r"},"content":[
            {"type":"toolCall","id":"send","name":"sessions_send","parentToolCallId":"outer",
             "arguments":{"message":"Checked"}},
            {"type":"toolResult","toolCallId":"send","toolName":"sessions_send","parentToolCallId":"outer",
             "isError":false,"content":[{"type":"text","text":"Sent"}]}]},
          {"role":"toolResult","toolCallId":"outer","toolName":"dispatch_action","content":"Sent",
           "__openclaw":{"runId":"r"}},
          {"role":"assistant","provider":"anthropic","model":"sample","stopReason":"toolUse",
           "__openclaw":{"runId":"r"},"content":[
            {"type":"toolCall","id":"card","name":"progress_card","arguments":{"markdown":"Checked"}}]},
          {"role":"toolResult","toolCallId":"card","toolName":"progress_card","content":"Saved",
           "__openclaw":{"runId":"r"}},
          {"role":"user","content":"Is it ready?","__openclaw":{"runId":"next","replyToId":"narration",
           "replyToPreview":{"text":"I’ll stop the watcher first.","senderLabel":"Assistant"},
           "senderIdentity":{"type":"profile","id":"blair"},"senderName":"Blair"}}
        ]
        """#.utf8))
        model.replaceMessages(history.flatMap(\.ingestedMessages))

        let shown = self.checked(self.inputs(model, options: .assistantTrace))
        XCTAssertEqual(shown.rows.map { $0.workMessage?.content.first?.type ?? "activity" }, [
            "text", "text", "activity", "thinking", "text", "activity", "text",
        ])
        let transcript = self.checked(self.inputs(model, options: .toolActivity))
        XCTAssertEqual(transcript.rows.map { row in
            row.workMessage.map { ChatMessageVisibleText.visibleText(in: $0) } ?? "[activity]"
        }, ["Check the trail map.", "I’ll stop the watcher first.", "[activity]", "Is it ready?"])
        let narration = try XCTUnwrap(transcript.rows.dropFirst().first?.workMessage)
        XCTAssertEqual(
            transcript.replyLines[narration.presentationID],
            ChatReplyLine(
                name: "Alex",
                targetID: transcript.rows.first?.workMessage?.presentationID,
                preview: "Check the trail map."))
        let question = try XCTUnwrap(transcript.rows.last?.workMessage)
        let original = try XCTUnwrap(transcript.replyLines[question.presentationID]?.targetID)
        XCTAssertEqual(
            ChatReplyAttribution.displayedRow(for: original, in: transcript.rows), narration.presentationID)
        guard case let .completedWork(work)? = transcript.rows.dropFirst(2).first else {
            return XCTFail("Expected one activity group after the narration")
        }
        XCTAssertTrue(work.isActivityRun)
        XCTAssertEqual(
            try ChatReplyAttribution.displayedRow(for: XCTUnwrap(work.messages.last?.id), in: transcript.rows), work.id)
        XCTAssertEqual(
            transcript.toolItems(in: work.messages, live: []).map(\.id),
            ["stop", "wait", "view", "send"])
        func steps(_ options: OpenClawChatDisplayOptions) -> [String] {
            ChatToolGroupSheet(
                selection: .work(work), focusedCallID: nil, liveTools: [], displayOptions: options, openChat: { _ in })
                .steps.map { step in
                    switch step {
                    case let .note(_, text): text
                    case let .tool(_, tool): tool.item.id
                    }
                }
        }
        XCTAssertEqual(
            steps(.assistantTrace),
            ["The map may be stale.", "stop", "wait", "List the sections.", "view", "send"])
        XCTAssertEqual(steps(.toolActivity), ["stop", "wait", "view", "send"])
    }

    func testRepliesReachMediaSplitFromItsTools() throws {
        let model = self.model()
        defer { model.detachTransport() }
        let history = try JSONDecoder().decode([OpenClawChatMessage].self, from: Data(#"""
        [
          {"role":"user","content":"Make a diagram.","__openclaw":{"id":"request","runId":"r"}},
          {"role":"assistant","provider":"anthropic","model":"sample","__openclaw":{"id":"diagram","runId":"r",
           "replyToId":"request","replyToPreview":{"text":"Make a diagram.","senderLabel":"Alex"}},"content":[
            {"type":"image","mimeType":"image/png","url":"https://example.test/diagram.png"},
            {"type":"toolCall","id":"notes","name":"read","arguments":{"path":"notes.txt"}},
            {"type":"tool_result","id":"notes","name":"read","text":"Done"}]},
          {"role":"user","content":"Keep it.","__openclaw":{"runId":"next","replyToId":"diagram",
           "replyToPreview":{"text":"Diagram","senderLabel":"Assistant"}}}
        ]
        """#.utf8))
        model.replaceMessages(history)
        let transcript = self.checked(self.inputs(model))
        XCTAssertEqual(transcript.rows.count, 4)
        let media = try XCTUnwrap(transcript.rows.dropFirst().first?.workMessage)
        XCTAssertEqual(media.content.map(\.type), ["image"])
        XCTAssertEqual(transcript.replyLines[media.presentationID]?.name, "Alex")
        let question = try XCTUnwrap(transcript.rows.last?.workMessage)
        let original = try XCTUnwrap(transcript.replyLines[question.presentationID]?.targetID)
        XCTAssertEqual(ChatReplyAttribution.displayedRow(for: original, in: transcript.rows), media.presentationID)
    }

    func testNestedToolStretchesStayGroupedWhenReplyTextStreams() async throws {
        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "nested-tool-stretches", withExtension: "json"))
        let wire = try JSONDecoder().decode([AnyCodable].self, from: Data(contentsOf: url))
        let model = self.model()
        defer { model.detachTransport() }
        await model.replaceMessages(OpenClawChatViewModel.decodeMessages(wire))
        model.adoptRun(runId: "sample-run", bufferedText: "Writing the summary.")
        XCTAssertEqual(model.streamingAssistantRunID, "sample-run")
        XCTAssertFalse(model.toolActivities.contains { !$0.isComplete })

        let transcript = self.checked(self.inputs(model))
        let groups = transcript.rows.compactMap { row -> ChatTranscriptRow.CompletedWork? in
            guard case let .completedWork(work) = row, work.isActivityRun else { return nil }
            return work
        }
        let steps = groups.map { transcript.toolItems(in: $0.messages, live: model.toolActivities) }
        XCTAssertEqual(steps.map { $0.map(\.id) }, [
            [
                "batch-a",
                "command-a",
                "file-1",
                "file-2",
                "file-3",
                "file-4",
                "chat-1",
                "chat-2",
                "chat-3",
                "search-1",
                "search-2",
                "search-3",
            ],
            ["batch-b", "batch-c", "command-b"],
            ["batch-d", "lookup-1", "lookup-2", "command-c"],
        ])
        XCTAssertEqual(steps.flatMap(\.self).filter(\.isError).map(\.id), ["batch-b"])
        XCTAssertEqual(transcript.rows.map { row in
            row.workMessage.map { ChatMessageVisibleText.visibleText(in: $0) } ?? "[activity]"
        }, [
            "Check the sample files.", "[activity]", "The file checks are finished. I’ll check the index.",
            "[activity]", "The index is ready. I’ll review the two records.", "[activity]",
            "The records are ready. I’ll write the summary.",
        ])

        let final = try JSONDecoder().decode(AnyCodable.self, from: Data(#"""
        {"role":"assistant","phase":"final_answer","provider":"openai","model":"gpt-4o",
         "content":"The sample checks are complete.","timestamp":1700000042001,
         "__openclaw":{"id":"answer","runId":"sample-run","recordTimestampMs":1700000042001}}
        """#.utf8))
        model.handleTransportEvent(.chat(.init(
            runId: "sample-run", sessionKey: "main", state: "final", message: final, errorMessage: nil)))
        XCTAssertEqual(
            self.checked(self.inputs(model)).rows.last?.workMessage?.rawText,
            "The sample checks are complete.")
        model.clearStreamingActivity()
        let settled = self.checked(self.inputs(model))
        let reopened = self.model()
        defer { reopened.detachTransport() }
        await reopened.replaceMessages(OpenClawChatViewModel.decodeMessages(wire + [final]))
        for projection in [settled, self.checked(self.inputs(reopened))] {
            XCTAssertEqual(projection.rows.count, 3)
            XCTAssertEqual(projection.rows.last?.workMessage?.rawText, "The sample checks are complete.")
            guard case let .completedWork(work)? = projection.rows.dropFirst().first else {
                return XCTFail("Expected one work summary above the answer")
            }
            XCTAssertFalse(work.isActivityRun)
            XCTAssertEqual(work.durationMilliseconds, 42000)
            XCTAssertEqual(work.messages.compactMap(\.streamSegmentID), ["note-1", "note-2", "note-3"])
            let items = projection.toolItems(in: work.messages, live: [])
            XCTAssertEqual(items.map(\.id), steps.flatMap(\.self).map(\.id))
            XCTAssertEqual(items.filter(\.isError).map(\.id), ["batch-b"])
        }
        let filtered = self.checked(self.inputs(reopened, options: [.toolActivity, .hidesFinishedCommentary]))
        XCTAssertEqual(filtered.rows.count, 3)
        XCTAssertEqual(filtered.rows.last?.workMessage?.rawText, "The sample checks are complete.")
    }

    func testLiveRunTransitionsReusePreparedHistoryUntilMessagesChange() {
        let model = self.model()
        defer { model.detachTransport() }
        let input = OpenClawChatMessage(
            role: "user", content: [.init(type: "text", text: "Route?")], timestamp: 1)
        var answer = OpenClawChatMessage(
            role: "assistant", content: [.init(type: "text", text: "Take the river trail.")], timestamp: 2)
        model.replaceMessages([input, answer])
        let idle = self.checked(self.inputs(model))
        XCTAssertNotNil(idle.metadata[answer.id])

        model.adoptRun(runId: "next", bufferedText: "First words")
        let active = self.checked(self.inputs(model))
        XCTAssertNil(active.metadata[answer.id], "A live, unbound reply changes trailing footer rules")
        model.adoptRun(runId: "next", bufferedText: "First words grow")
        model.flushPendingStreamingAssistantDisplay()
        let grown = self.checked(self.inputs(model))
        model.clearPendingRun("next")
        model.clearStreamingActivity()
        let settled = self.checked(self.inputs(model))
        XCTAssertEqual(settled.metadata, idle.metadata)

        answer.content[0].text = "Take the hill trail."
        model.replaceMessages([input, answer])
        let edited = self.checked(self.inputs(model))
        XCTAssertEqual(edited.inspectionRows.last?.workMessage?.rawText, "Take the hill trail.")

        // The unfiltered inspection array is the prepared history itself. Keeping every result alive
        // distinguishes reuse from rebuilding an equal array for each new presentation state.
        idle.inspectionRows.withUnsafeBufferPointer { first in
            for projection in [active, grown, settled] {
                projection.inspectionRows.withUnsafeBufferPointer { next in
                    XCTAssertEqual(first.baseAddress, next.baseAddress)
                }
            }
            edited.inspectionRows.withUnsafeBufferPointer { next in
                XCTAssertNotEqual(first.baseAddress, next.baseAddress)
            }
        }
    }

    func testCorrectedAnswerReleasesThePreviousTailWhileReusingThePrefix() throws {
        let model = self.model()
        defer { model.detachTransport() }
        func prompt(_ name: String, at time: Int) throws -> OpenClawChatMessage {
            try JSONDecoder().decode(OpenClawChatMessage.self, from: Data("""
            {"role":"user","content":"Question","timestamp":\(time),"__openclaw":{\
            "senderIdentity":{"type":"profile","id":"\(name)"},"senderName":"\(name)"}}
            """.utf8))
        }
        let prefix = try [
            prompt("Alex", at: 1),
            OpenClawChatMessage(role: "assistant", content: [.init(type: "text", text: "Done")], timestamp: 2),
            OpenClawChatMessage(
                role: "user",
                content: [.init(type: "text", text: "Context")],
                timestamp: 3,
                provenance: .init(kind: "internal_system", sourceTool: "cli_harness_context")),
            prompt("Blair", at: 4),
        ]
        let reply = OpenClawChatMessage(
            role: "assistant", content: [.init(type: "text", text: "Corrected")], timestamp: 5)
        weak var previous: NSString?
        autoreleasepool {
            var original = reply
            let detail = NSString(string: UUID().uuidString)
            original.details = AnyCodable(detail)
            original.content[0].text = "Draft"
            previous = detail
            model.replaceMessages(prefix + [original])
            _ = self.checked(self.inputs(model))
        }
        XCTAssertNotNil(previous)
        model.replaceMessages(prefix + [reply])
        let projected = self.checked(self.inputs(model))
        XCTAssertEqual(projected.rows.map(\.id), [prefix[0].id, prefix[1].id, prefix[3].id, reply.id])
        XCTAssertNil(previous)
        let line = ChatReplyLine(name: "Blair", targetID: prefix[3].presentationID, preview: "Question")
        XCTAssertEqual(projected.replyLines[reply.presentationID], line)
        let expanded = self.checked(self.inputs(model, collapse: false))
        XCTAssertTrue(expanded.replyLines.isTriviallyIdentical(to: projected.replyLines))

        let next = OpenClawChatMessage(role: "user", content: [.init(type: "text", text: "Another")], timestamp: 6)
        model.replaceMessages(prefix + [reply, next])
        let appended = self.checked(self.inputs(model, collapse: false))
        XCTAssertEqual(appended.inspectionRows.firstIndex { $0.id == next.id }, 4)
        XCTAssertEqual(appended.replyLines[reply.presentationID], line)

        model.replaceMessages(prefix + [reply])
        let restored = self.checked(self.inputs(model, collapse: false))
        XCTAssertEqual(restored.inspectionRows, projected.inspectionRows)
        XCTAssertEqual(restored.replyLines, projected.replyLines)
    }

    func testIdleReturnShowsItsLineWhileTheChatIsOpen() throws {
        let model = self.model()
        defer { model.detachTransport() }
        let rows = try JSONDecoder().decode([OpenClawChatMessage].self, from: Data(#"""
        [{"role":"user","content":[{"type":"text","text":"Hello again"}],"timestamp":1},
         {"role":"assistant","content":[{"type":"text","text":"Welcome back"}],"timestamp":2,
          "__openclaw":{"contextHandoff":{"omitted":40,"idle":true}}},
         {"role":"user","content":[{"type":"text","text":"And now?"}],"timestamp":3},
         {"role":"assistant","content":[{"type":"text","text":"Still here"}],"timestamp":4,
          "__openclaw":{"contextHandoff":{"omitted":40,"idle":true}}}]
        """#.utf8))
        for count in 1...rows.count {
            model.replaceMessages(Array(rows.prefix(count)))
            let lines = self.checked(self.inputs(model)).rows.count { row in
                guard case let .historyDivider(line) = row else { return false }
                return line.kind == .idleCompaction(nil)
            }
            XCTAssertEqual(lines, count / 2)
        }
    }

    func testTerminalPrefixMatchesFreshProjectionWithLateRunsAndSameIDEdits() {
        let model = self.model()
        defer { model.detachTransport() }
        func message(_ role: String, _ text: String, _ run: String?, _ time: Double) -> OpenClawChatMessage {
            .init(role: role, content: [.init(type: "text", text: text)], timestamp: time, transcriptRunID: run)
        }
        let input = message("user", "Earlier", "old", 1)
        var prior = message("assistant", "Completed", "old", 2)
        let user = message("user", "Current", "new", 3)
        var rows = [input, prior, user]
        model.replaceMessages(rows)
        _ = self.checked(self.inputs(model))
        model.adoptRun(runId: "new", bufferedText: "Opening")
        _ = self.checked(self.inputs(model))
        rows.append(message("assistant", "Finished", "new", 4))
        model.replaceMessages(rows)
        model.clearPendingRun("new")
        model.clearStreamingActivity()
        let complete = self.checked(self.inputs(model))
        XCTAssertEqual(complete.rows.map(\.id), rows.map(\.id))
        prior.content[0].text = "Corrected old answer"
        rows[1] = prior
        model.replaceMessages(rows)
        _ = self.checked(self.inputs(model))
        rows.append(message("assistant", "Arrived late", "old", 5))
        model.replaceMessages(rows)
        _ = self.checked(self.inputs(model))
    }

    func testNextQuestionRechecksNestedWorkAcrossTurns() throws {
        let model = self.model()
        defer { model.detachTransport() }
        let history = """
        [
          {"role":"user","content":"First","__openclaw":{"runId":"trip:user"}},
          {"role":"assistant","content":"Done","__openclaw":{"runId":"trip:user"}},
          {"role":"user","content":"Continue"},
          {"role":"custom","customType":"openclaw.nested-tool.v1","__openclaw":{"runId":"trip:user:user"},
           "content":[{"type":"toolCall","id":"inner","parentToolCallId":"outer","name":"read"}]},
          {"role":"assistant","content":"Late answer","provider":"openai","model":"sample","phase":"final_answer",
           "__openclaw":{"runId":"trip:user:user"}}
        ]
        """
        let rows = try JSONDecoder().decode([OpenClawChatMessage].self, from: Data(history.utf8))
        model.replaceMessages(Array(rows.prefix(2)))
        _ = self.history.project(self.inputs(model))
        model.replaceMessages(Array(rows.prefix(3)))
        _ = self.checked(self.inputs(model))
        model.replaceMessages(rows)
        _ = self.history.project(self.inputs(model))
        model.replaceMessages(rows + [.init(role: "user", content: [.init(type: "text", text: "Next")], timestamp: 6)])
        _ = self.checked(self.inputs(model))
    }

    private func sharesCellStorage(_ lhs: [ChatAssistantListCell], _ rhs: [ChatAssistantListCell]) -> Bool {
        lhs.withUnsafeBufferPointer { left in
            rhs.withUnsafeBufferPointer { right in
                !left.isEmpty && left.baseAddress == right.baseAddress
            }
        }
    }

    func testConfirmingSessionIDReusesUnchangedListCells() {
        let model = self.model()
        defer { model.detachTransport() }
        let history = ChatAssistantListCell.History()
        let rows: [ChatTranscriptRow] = (0..<120).map { index in
            .message(.init(
                role: index.isMultiple(of: 2) ? "user" : "assistant",
                content: [.init(type: "text", text: "Message \(index)")],
                timestamp: Double(index),
                transcriptRunID: "turn-\(index / 2)"))
        }
        func project() -> [ChatAssistantListCell] {
            history.project(rows: rows, model: model, liveRunID: nil, hasLive: false, search: false)
        }
        XCTAssertNil(model.sessionId)
        let cached = project()
        XCTAssertEqual(cached.count, rows.count)
        model.sessionId = "first"
        let confirmed = project()
        let reused = self.sharesCellStorage(cached, confirmed)
        print(
            "First session ID confirmation: \(reused ? 0 : 1) flat list rebuild(s), \(reused ? 0 : confirmed.count) reprojected cells")
        XCTAssertTrue(reused, "Confirming the first ID must reuse the cached cells")
        XCTAssertEqual(confirmed.map(\.id), cached.map(\.id))
        XCTAssertEqual(confirmed.map(\.joinsAbove), cached.map(\.joinsAbove))
        XCTAssertEqual(confirmed.map(\.joinsBelow), cached.map(\.joinsBelow))
        XCTAssertEqual(confirmed.map(\.readingMembers), cached.map(\.readingMembers))
        XCTAssertTrue(self.sharesCellStorage(confirmed, project()))
        model.sessionId = "replacement"
        let replaced = project()
        XCTAssertFalse(self.sharesCellStorage(confirmed, replaced), "The confirmed ID must be recorded")
        model.sessionId = nil
        XCTAssertFalse(self.sharesCellStorage(replaced, project()))
    }

    func testSessionIDConfirmationDoesNotReuseChangedListInputs() {
        let model = self.model()
        let other = self.model()
        defer {
            model.detachTransport()
            other.detachTransport()
        }
        let row = ChatTranscriptRow.message(.init(
            role: "user", content: [.init(type: "text", text: "Old")], timestamp: 1))
        let newRow = ChatTranscriptRow.message(.init(
            role: "user", content: [.init(type: "text", text: "New")], timestamp: 2))
        func check(
            _ change: () -> Void = {}, owner: OpenClawChatViewModel? = nil,
            rows: [ChatTranscriptRow]? = nil, live: Bool = false, run: String? = nil, search: Bool = false,
            file: StaticString = #filePath, line: UInt = #line)
        {
            let history = ChatAssistantListCell.History()
            model.sessionId = nil
            let cached = history.project(rows: [row], model: model, liveRunID: nil, hasLive: false, search: false)
            change()
            let next = owner ?? model
            next.sessionId = "confirmed"
            let result = history.project(
                rows: rows ?? [row], model: next, liveRunID: run, hasLive: live, search: search)
            XCTAssertFalse(self.sharesCellStorage(cached, result), file: file, line: line)
        }
        check(owner: other)
        check(rows: [newRow])
        check(live: true)
        check(run: "other-run")
        check(search: true)
        check { model.sessionGeneration &+= 1 }
        check { model.switchSession(to: "another-session") }
    }

    func testOnlyTheLatestAnswerAcrossSeparateSegmentsHoldsTheReadingPosition() {
        let model = self.model()
        defer { model.detachTransport() }
        let history = ChatAssistantListCell.History()
        func row(_ role: String, _ text: String, run: String? = "run", phase: String? = nil) -> ChatTranscriptRow {
            .message(.init(
                role: role,
                content: [.init(type: "text", text: text)],
                timestamp: nil,
                transcriptRunID: run,
                phase: phase))
        }
        func keys(_ rows: [ChatTranscriptRow], live: Bool) -> [ChatReadingRowKey] {
            history.project(rows: rows, model: model, liveRunID: live ? "run" : nil, hasLive: live, search: false)
                .map(ChatReadingRowKey.init)
        }
        let question = row("user", "Where do I turn?")
        let earlier = row("assistant", "Take the left fork.", phase: "final_answer")
        let update = row("assistant", "Road update", run: nil)
        let prefix = [question, earlier, update]
        let final = row("assistant", "Then follow the river.", phase: "final_answer")
        let prefixKeys = prefix.map { ChatReadingRowKey.cell(.row($0.id)) }
        let expected = prefixKeys + [.answer("run")]
        XCTAssertEqual(keys(prefix, live: true), expected)
        XCTAssertEqual(keys(prefix + [final], live: false), expected)

        let step = row("assistant", "Checking the trail.", phase: "commentary")
        let partial = prefix + [step]
        XCTAssertEqual(keys(partial, live: true), prefixKeys + [.cell(.row(step.id)), .answer("run")])
        XCTAssertEqual(keys(partial, live: false), [
            .cell(.row(question.id)), .answer("run"), .cell(.row(update.id)), .cell(.row(step.id)),
        ])
    }

    func testTerminalCellProjectionMatchesFullGroupingIncludingLateRunsAndCorrections() {
        let model = self.model()
        defer { model.detachTransport() }
        func row(_ role: String, run: String?, text: String) -> ChatTranscriptRow {
            .message(.init(role: role, content: [.init(type: "text", text: text)], timestamp: 1, transcriptRunID: run))
        }
        func check(_ history: ChatAssistantListCell.History, _ rows: [ChatTranscriptRow], _ run: String?, live: Bool) {
            let expected = ChatAssistantListCell.cells(ChatAssistantRunGroup.build(
                rows, liveRunID: run, hasLiveContent: live, searchActive: false)[...])
            let actual = history.project(rows: rows, model: model, liveRunID: run, hasLive: live, search: false)
            XCTAssertEqual(actual.map(\.id), expected.map(\.id))
            XCTAssertEqual(actual.map(\.group.id), expected.map(\.group.id))
            XCTAssertEqual(actual.map(\.group.answerID), expected.map(\.group.answerID))
            XCTAssertEqual(actual.map(\.joinsAbove), expected.map(\.joinsAbove))
            XCTAssertEqual(actual.map(\.joinsBelow), expected.map(\.joinsBelow))
            XCTAssertEqual(actual.map { $0.group.parts.map(\.id) }, expected.map { $0.group.parts.map(\.id) })
            XCTAssertEqual(actual.compactMap { $0.part?.id }, expected.compactMap { $0.part?.id })
            for (a, b) in zip(actual, expected) {
                if case let .row(r)? = a.part, case let .row(s)? = b.part { XCTAssertEqual(r, s) }
            }
        }
        let prefix = [row("user", run: "old", text: "Old"), row("assistant", run: "old", text: "Done")]
        for owner in ["run", nil] as [String?] {
            let before = prefix + [row("user", run: owner, text: "Current"), row("assistant", run: owner, text: "Step")]
            let history = ChatAssistantListCell.History()
            check(history, before, "run", live: true)
            check(history, before + [row("assistant", run: "run", text: "Finished")], nil, live: false)
            check(history, before, "run", live: true)
            check(history, before + [row("assistant", run: "old", text: "Late")], nil, live: false)
            check(history, before, "run", live: true)
            var corrected = before
            if case var .message(message) = corrected[1] {
                message.content[0].text = "Updated"
                corrected[1] = .message(message)
            }
            check(history, corrected, nil, live: false)
        }
    }

    func testToolDiffUpdatesTheStepWithoutInvalidatingHistory() {
        let model = self.model()
        defer { model.detachTransport() }
        let call = OpenClawChatPendingToolCall(
            toolCallId: "edit", name: "apply_patch", args: nil, startedAt: 1, isError: nil, runID: "run")
        model.turnToolCallsById[call.id] = call
        let changed = Mutex(false)
        let inputs = withObservationTracking { self.inputs(model) } onChange: { changed.withLock { $0 = true } }
        let stat = ChatToolDiffStat(added: 3, removed: 1)
        model.turnToolCallsById[call.id]?.diffStat = stat
        let steps = self.checked(inputs).toolItems(for: "run", live: model.toolActivities)
        XCTAssertEqual(steps.first?.liveDiffStat, stat)
        XCTAssertFalse(changed.withLock { $0 })
        model.turnToolCallsById[call.id]?.isComplete = true
        XCTAssertTrue(changed.withLock { $0 })
    }

    func testInlineToolsReadOnlyTheNamedCallsFromTheirRun() throws {
        let model = self.model()
        defer { model.detachTransport() }
        for (id, run) in [("first", "run"), ("other", "parallel"), ("edit", "run")] {
            model.turnToolCallsById[id] = .init(
                toolCallId: id, name: "apply_patch", args: nil, startedAt: 1, isError: nil, runID: run)
        }
        let message = OpenClawChatMessage(
            role: "assistant",
            content: [.init(type: "toolCall", id: "other"), .init(type: "toolCall", id: "edit")],
            timestamp: 1,
            transcriptRunID: "run")
        let inputs = ChatRowPassInputs(
            contextWindowTokens: nil,
            liveToolCalls: ChatRowPassInputs.liveToolCallsByRun(model.transcriptTools),
            actionSources: [])
        model.turnToolCallsById["edit"]?.diffStat = .init(added: 3, removed: 1)
        let edit = try XCTUnwrap(model.turnToolCallsById["edit"])
        XCTAssertEqual(inputs.tools(for: message, model: model), [edit])
    }

    func testToolUpdatesReuseClosedReceiptsUntilHistoryChangesOutsideTheTurn() throws {
        let model = self.model()
        defer { model.detachTransport() }
        var messages = try JSONDecoder().decode([OpenClawChatMessage].self, from: Data(#"""
        [
          {"role":"user","content":"Earlier task","timestamp":1},
          {"role":"assistant","content":[{"type":"toolCall","id":"old-call","name":"read"}],"timestamp":2},
          {"role":"toolResult","toolCallId":"old-call","content":"First receipt","timestamp":3},
          {"role":"assistant","content":"Earlier answer","timestamp":4},
          {"role":"user","content":"Current task","timestamp":5,"__openclaw":{"runId":"current"}}
        ]
        """#.utf8))
        let oldCall = messages[1].id
        func receipt(_ projection: Projection) throws -> [OpenClawChatMessageContent] {
            try XCTUnwrap(projection.inspectionRows.first { $0.id == oldCall }?.workMessage).content
        }
        model.replaceMessages(messages)
        model.adoptRun(runId: "current", bufferedText: "")
        let before = try receipt(self.checked(self.inputs(model)))
        XCTAssertEqual(before.last?.text, "First receipt")
        model.handleTransportEvent(.agent(.init(runId: "current", seq: 1, stream: "tool", ts: 6, data: [
            "phase": .init("start"), "name": .init("read"), "toolCallId": .init("active-call"),
        ])))
        let during = try receipt(self.checked(self.inputs(model)))
        // Joining the old call and its result allocates a new content buffer. Compare two live
        // buffers so equality alone cannot pass while every tool event repeats the join.
        before.withUnsafeBufferPointer { a in
            during.withUnsafeBufferPointer { b in XCTAssertEqual(a.baseAddress, b.baseAddress) }
        }
        messages[2].content[0].text = "Corrected receipt"
        model.replaceMessages(messages)
        XCTAssertEqual(try receipt(self.checked(self.inputs(model))).last?.text, "Corrected receipt")
        messages.remove(at: 2)
        model.replaceMessages(messages)
        XCTAssertEqual(try receipt(self.checked(self.inputs(model))).count, 1)
        let page = OpenClawChatMessage(role: "user", content: [.init(type: "text", text: "Earlier page")], timestamp: 0)
        messages.insert(page, at: 0)
        model.replaceMessages(messages)
        XCTAssertEqual(self.checked(self.inputs(model)).inspectionRows.first?.id, page.id)
        let blocks: [OpenClawChatMessageContent] = [
            .init(type: "text", text: "Starting"), .init(type: "toolCall", id: "active-call", name: "read"),
            .init(type: "text", text: "Read it"),
        ]
        let split = OpenClawChatMessage(role: "assistant", content: blocks, timestamp: 7, transcriptRunID: "current")
        messages.append(split)
        model.replaceMessages(messages)
        let parts = try XCTUnwrap(self.checked(self.inputs(model)).inspectionRows.last?.workMessage)
            .workPresentationParts
        XCTAssertEqual(parts.compactMap(\.presentationBlockIndex), [0, 1, 2])
        model.handleTransportEvent(.chat(.init(
            runId: "current",
            sessionKey: "main",
            state: "final",
            message: .init(["role": "assistant", "content": "Task finished."]),
            errorMessage: nil)))
        XCTAssertEqual(self.checked(self.inputs(model)).rows.last?.workMessage?.rawText, "Task finished.")
    }

    func testMacPermissionFailureStaysVisibleAfterTheAnswer() throws {
        let model = self.model()
        defer { model.detachTransport() }
        let messages = try JSONDecoder().decode([OpenClawChatMessage].self, from: Data(#"""
        [
          {"role":"user","content":"Take a screenshot.","timestamp":1},
          {"role":"assistant","provider":"openai","model":"test-model","timestamp":2,
           "content":[{"type":"toolCall","id":"capture","name":"computer"}]},
          {"role":"toolResult","toolCallId":"capture","toolName":"computer","isError":true,"timestamp":3,
           "content":"Capture failed.","details":{"status":"error","permissionMissing":{
             "nodeId":"mac-1","nodeName":"Field notebook","command":"screen.snapshot",
             "capabilities":["screenRecording"],"state":"denied"}}},
          {"role":"assistant","provider":"openai","model":"test-model","timestamp":4,
           "phase":"final_answer","content":"I couldn’t take a screenshot."}
        ]
        """#.utf8))
        model.replaceMessages(messages)
        let rows = self.checked(self.inputs(model)).rows
        XCTAssertEqual(rows.compactMap(\.workMessage).map(\.id), [messages[0].id, messages[1].id, messages[3].id])
        let refusal = try XCTUnwrap(rows[1].workMessage)
        let request = try XCTUnwrap(ChatToolActivity.items(message: refusal).first?.permissionRequest)
        XCTAssertEqual(request.nodeName, "Field notebook")
        XCTAssertEqual(request.capabilities, ["screenRecording"])
        XCTAssertEqual(request.state, .denied)

        let repeated = AnyCodable(["permissionMissing": AnyCodable([
            "nodeId": AnyCodable("mac-1"),
            "command": AnyCodable("screen.snapshot"),
            "capabilities": AnyCodable([AnyCodable("camera"), AnyCodable("camera")]),
            "state": AnyCodable("denied"),
        ])])
        XCTAssertNil(ChatToolActivity.permissionRequest(in: repeated))
        let nullName = AnyCodable(["permissionMissing": AnyCodable([
            "nodeId": AnyCodable("mac-1"),
            "nodeName": AnyCodable(NSNull()),
            "command": AnyCodable("screen.snapshot"),
            "capabilities": AnyCodable([AnyCodable("screenRecording")]),
            "state": AnyCodable("denied"),
        ])])
        XCTAssertNil(ChatToolActivity.permissionRequest(in: nullName))

        // Two refusals of the same call each keep their notice instead of folding into one attempt row.
        XCTAssertNil(try ChatToolRepeats.key(for: XCTUnwrap(ChatToolActivity.items(message: refusal).first)))

        func recovery(_ state: String, _ capabilities: String) throws -> ChatPermissionNotice.Recovery {
            let json = #"{"nodeId":"mac-1","command":"camera.list","capabilities":"# + capabilities +
                #","state":""# + state + #""}"#
            return try ChatPermissionNotice.recovery(
                for: JSONDecoder().decode(NodePermissionRequest.self, from: Data(json.utf8)))
        }
        XCTAssertEqual(try recovery("denied", #"["screenRecording"]"#), .permissions)
        XCTAssertEqual(try recovery("stale-grant", #"["accessibility"]"#), .permissions)
        XCTAssertEqual(try recovery("not-determined", #"["camera"]"#), .permissions)
        XCTAssertEqual(try recovery("disabled-in-openclaw", #"["cameraEnabled"]"#), .capabilities)
        XCTAssertEqual(try recovery("disabled-in-openclaw", #"["location"]"#), .permissions)
        XCTAssertEqual(try recovery("restart-required", #"["screenRecording"]"#), .relaunch)
    }

    func testLiveMacPermissionRefusalStandsAloneWhileHistoryHoldsOnlyTheCall() throws {
        let model = self.model()
        defer { model.detachTransport() }
        let messages = try JSONDecoder().decode([OpenClawChatMessage].self, from: Data(#"""
        [
          {"role":"user","content":"Read the notes, then take a screenshot.","timestamp":1},
          {"role":"assistant","timestamp":2,"__openclaw":{"id":"read-call","runId":"run"},
           "content":[{"type":"toolCall","id":"read","name":"read","arguments":{"path":"notes.md"}}]},
          {"role":"toolResult","toolCallId":"read","toolName":"read","timestamp":3,
           "__openclaw":{"id":"read-result","runId":"run"},"content":"Notes"},
          {"role":"assistant","timestamp":4,"__openclaw":{"id":"capture-call","runId":"run"},
           "content":[{"type":"toolCall","id":"capture","name":"computer"}]}
        ]
        """#.utf8))
        model.replaceMessages(messages)
        var call = OpenClawChatPendingToolCall(
            toolCallId: "capture", name: "computer", args: nil, startedAt: 4, isError: true, runID: "run")
        call.isComplete = true
        call.result = AnyCodable(["details": AnyCodable(["permissionMissing": AnyCodable([
            "nodeId": AnyCodable("mac-1"),
            "command": AnyCodable("screen.snapshot"),
            "capabilities": AnyCodable([AnyCodable("screenRecording")]),
            "state": AnyCodable("denied"),
        ])])])
        model.turnToolCallsById[call.id] = call

        // The saved call, not a live copy, carries the refusal out of the activity group.
        let rows = self.checked(self.inputs(model)).rows.compactMap(\.workMessage)
        let capture = try XCTUnwrap(rows.first { $0.id == messages[3].id })
        XCTAssertTrue(capture.standsAlone)
        XCTAssertEqual(rows.count { $0.content.contains { $0.id == "capture" } }, 1)
    }

    func testDisplayFiltersSearchAndCollapsePreserveReceiptOrder() throws {
        let model = self.model()
        defer { model.detachTransport() }
        var messages = try JSONDecoder().decode([OpenClawChatMessage].self, from: Data(#"""
        [
          {"role":"user","content":"Find a route","timestamp":1,"__openclaw":{"runId":"route"}},
          {"role":"assistant","provider":"openai","model":"map-model","timestamp":2,"__openclaw":{"runId":"route"},
           "content":[{"type":"thinking","thinking":"Compare trails"}]},
          {"role":"assistant","provider":"openai","model":"map-model","timestamp":3,"__openclaw":{"runId":"route"},
           "content":[{"type":"toolCall","id":"map","name":"read"}]},
          {"role":"toolResult","toolCallId":"map","toolName":"read","content":"River trail","timestamp":4},
          {"role":"assistant","provider":"openai","model":"map-model","timestamp":5,"__openclaw":{"runId":"route"},
           "phase":"final_answer","content":"Take the river trail."}
        ]
        """#.utf8))
        model.replaceMessages(messages)
        let ids = messages.map(\.id)
        let folded = self.checked(self.inputs(model))
        guard case let .completedWork(work)? = folded.rows.dropFirst().first else {
            return XCTFail("Expected one disclosure between the input and answer")
        }
        XCTAssertEqual(folded.rows.map(\.id), [ids[0], work.id, ids[4]])
        XCTAssertEqual(work.messages.map(\.id), [ids[1], ids[2]])
        XCTAssertEqual(folded.toolItems(in: work.messages, live: []).map(\.resultText), ["River trail"])
        XCTAssertEqual(folded.metadata[ids[4]]?.model, "map-model")
        let groups = ChatAssistantRunGroup.build(
            folded.rows, liveRunID: nil, hasLiveContent: false, searchActive: false)
        XCTAssertEqual(groups.map(\.id), [.row(ids[0]), .run("route", ids[0], 0)])
        XCTAssertEqual(groups.last?.answerID, ids[4])
        let filters: [(OpenClawChatDisplayOptions, [UUID])] = [
            ([], [ids[0], ids[4]]), (.reasoning, [ids[0], ids[1], ids[4]]),
            (.toolActivity, [ids[0], ids[2], ids[4]]), (.assistantTrace, [ids[0], ids[1], ids[2], ids[4]]),
        ]
        for (options, expected) in filters {
            let flat = self.checked(self.inputs(model, options: options, collapse: false))
            XCTAssertEqual(flat.rows.map(\.id), expected)
        }
        _ = self.checked(self.inputs(model)) // Search alone opens the same folded work.
        let searching = self.checked(self.inputs(model, search: true))
        XCTAssertEqual(searching.rows.map(\.id), [ids[0], ids[1], ids[2], ids[4]])
        XCTAssertEqual(searching.rows.compactMap(\.workMessage).map(\.hasWorkReplyContent), [false, false, false, true])
        messages[3].content[0].text = "Hill trail"
        model.replaceMessages(messages)
        let corrected = self.checked(self.inputs(model, search: true))
        XCTAssertEqual(corrected.rows.map(\.id), searching.rows.map(\.id))
        XCTAssertEqual(corrected.toolItems(for: "route", live: []).map(\.resultText), ["Hill trail"])

        messages[1].provider = "anthropic"
        messages[1].model = "claude"
        model.replaceMessages(messages)
        let mixed = self.checked(self.inputs(model, options: .toolActivity))
        XCTAssertEqual(mixed.rows.map(\.id), [ids[0], ids[2], ids[4]])
    }

    func testSplitActionsUseTheFullMessageWhileReadingTrimmedHistory() throws {
        let model = self.model()
        defer { model.detachTransport() }
        let rows = try JSONDecoder().decode([OpenClawChatMessage].self, from: Data(#"""
        [
          {"role":"user","content":"Which trail?","__openclaw":{"runId":"route"}},
          {"role":"assistant","provider":"openai","model":"map","__openclaw":{"runId":"route"},
           "phase":"final_answer","content":[{"type":"text","text":"First finding."},
             {"type":"toolCall","id":"check","name":"read"},{"type":"text","text":"Last finding."}]},
          {"role":"toolResult","toolCallId":"check","toolName":"read",
           "content":"Receipt","__openclaw":{"runId":"route"}},
          {"role":"user","content":"Next?"}
        ]
        """#.utf8))
        let snapshot = ChatReaderHistorySnapshot(messages: rows, deletionRevision: 0)
        var edited = rows
        edited[1].content[2].text = "Corrected last finding."
        model.replaceMessages(edited)
        let previous = snapshot.presentation(current: model.transcriptMessages, deletionRevision: 0)
        model.replaceMessages([rows[3]])
        let shown = snapshot.presentation(current: model.transcriptMessages, deletionRevision: 0, previous: previous)
        let history = self.checked(Projection.Inputs(
            shown,
            model: model,
            displayOptions: .assistantTrace,
            searchActive: false,
            collapsesWork: true,
            streamingTextRunID: nil))
        let part = try XCTUnwrap(history.rows.compactMap(\.workMessage).first { $0.presentationBlockIndex == 0 })
        let inputs = ChatRowPassInputs(
            contextWindowTokens: nil, liveToolCalls: [:], actionSources: history.actionSources)
        XCTAssertEqual(inputs.actionMessage(for: part), edited[1])
    }

    func testSameIDHistoryEditsAndCancellationReplaceMiddleRowAndFooter() throws {
        let model = self.model()
        defer { model.detachTransport() }
        let input = OpenClawChatMessage(role: "user", content: [.init(type: "text", text: "Route?")], timestamp: 1)
        var answer = OpenClawChatMessage(
            role: "assistant", content: [.init(type: "text", text: "Use trail A.")], timestamp: 2, model: "map-a")
        let queued = OpenClawChatMessage(role: "user", content: [.init(type: "text", text: "Next?")], timestamp: 3)
        model.replaceMessages([input, answer, queued])
        let before = self.checked(self.inputs(model))
        XCTAssertEqual(before.rows.map(\.id), [input.id, answer.id, queued.id])
        answer.content[0].text = "Use trail B."
        answer.model = "map-b"
        model.replaceMessages([input, answer, queued])
        let edited = self.checked(self.inputs(model))
        let row = try XCTUnwrap(edited.rows.first { $0.id == answer.id }?.workMessage)
        XCTAssertEqual(ChatMessageVisibleText.visibleText(in: row), "Use trail B.")
        XCTAssertEqual(edited.metadata[answer.id]?.model, "map-b")
        model.removeCanceledOutboxMessage(queued.id)
        let deleted = self.checked(self.inputs(model))
        XCTAssertEqual(deleted.rows.map(\.id), [input.id, answer.id])
        XCTAssertNil(deleted.metadata[queued.id])
    }

    func testIdenticalHistoryIsScopedToModelSessionTargetAndSessionID() {
        let a = self.model()
        let b = self.model()
        defer {
            a.detachTransport()
            b.detachTransport()
        }
        let message = OpenClawChatMessage(
            role: "user", content: [.init(type: "text", text: "Saved route")], timestamp: 1)
        a.replaceMessages([message])
        b.replaceMessages([message])
        let first = self.inputs(a)
        let otherModel = self.inputs(b)
        XCTAssertNotEqual(otherModel, first, "Both readers route to main and contain the same row")
        b.sessionId = "second-transcript"
        let otherID = self.inputs(b)
        XCTAssertNotEqual(otherID, otherModel)
        b.syncActiveAgentId("cartographer")
        // Replay the same data and session ID under main's new agent, leaving only routing different.
        b.replaceMessages([message])
        b.sessionId = "second-transcript"
        let otherTarget = self.inputs(b)
        XCTAssertEqual(a.sessionKey, b.sessionKey)
        XCTAssertNotEqual(a.currentSessionTarget, b.currentSessionTarget)
        XCTAssertNotEqual(otherTarget, otherID)
        for inputs in [first, otherModel, otherID, otherTarget, first] {
            XCTAssertEqual(self.checked(inputs).rows.map(\.id), [message.id])
        }
    }
}
