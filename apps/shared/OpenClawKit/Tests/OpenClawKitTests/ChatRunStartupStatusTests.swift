import Foundation
import Testing
@testable import OpenClawChatUI

@Suite("ChatRunStartup")
struct ChatRunStartupTests {
    private func status(_ text: String, seq: Int?, retrying: Bool = false, run: String = "r") -> ChatRunStartup {
        ChatRunStartup(runID: run, state: .status(text, retrying: retrying), seq: seq)
    }

    private func activity(seq: Int?, run: String = "r") -> ChatRunStartup {
        ChatRunStartup(runID: run, state: .activity, seq: seq)
    }

    @Test func `a status event decodes its phase and maps to the Control UI wording`() throws {
        let json = #"{"runId":"r","sessionKey":"main","state":"status","phase":"starting_model","seq":4}"#
        let event = try JSONDecoder().decode(OpenClawChatEventPayload.self, from: Data(json.utf8))
        #expect(event.state == "status" && event.phase == "starting_model" && event.seq == 4)
        #expect(ChatRunStartup.state(phase: event.phase, retry: event.retry)
            == .status("Waiting for a response…", retrying: false))
        let retry = OpenClawChatEventPayload.Retry(attempt: 2, maxAttempts: 5)
        #expect(ChatRunStartup.state(phase: "starting_model", retry: retry) == .status("Retrying… 2/5", retrying: true))
        #expect(ChatRunStartup.state(phase: "something_new", retry: nil) == nil)
    }

    @Test func `worktree base preparation shows workspace progress before the model starts`() {
        #expect(ChatRunStartup.state(phase: "preparing_worktree_base", retry: nil)
            == .status("Preparing workspace…", retrying: false))
    }

    @Test func `a replayed older status does not come back after the run moved on`() {
        let waiting = self.status("Waiting for a response…", seq: 3)
        // Newer status replaces older; an older or unsequenced one is ignored.
        #expect(ChatRunStartup
            .reconciled(current: self.status("Preparing this turn…", seq: 2), next: waiting) == waiting)
        #expect(ChatRunStartup
            .reconciled(current: waiting, next: self.status("Preparing this turn…", seq: 2)) == waiting)
        #expect(ChatRunStartup
            .reconciled(current: waiting, next: self.status("Preparing this turn…", seq: nil)) == waiting)

        // A chat delta ends the startup line and keeps the agent sequence for later comparisons.
        let active = ChatRunStartup.reconciled(current: waiting, next: self.activity(seq: nil))
        #expect(active == self.activity(seq: 3))
        // After activity, an ordinary status never returns, whatever its sequence; a newer retry does.
        #expect(ChatRunStartup
            .reconciled(current: active, next: self.status("Waiting for a response…", seq: 9)) == active)
        #expect(ChatRunStartup.reconciled(current: active, next: self.status("Retrying… 1/3", seq: 2, retrying: true))
            == active)
        let retry = self.status("Retrying… 1/3", seq: 5, retrying: true)
        #expect(ChatRunStartup.reconciled(current: active, next: retry) == retry)
    }

    @Test func `another run starts from its own first status`() {
        let old = self.activity(seq: 40)
        let fresh = self.status("Preparing this turn…", seq: 1, run: "next")
        #expect(ChatRunStartup.reconciled(current: old, next: fresh) == fresh)
    }
}

@MainActor
struct ChatRunStartupTransportTests {
    private func model() -> OpenClawChatViewModel {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: ToolResultIngestionTransport())
        model.pendingRuns.insert("r")
        return model
    }

    private func chat(_ json: String, model: OpenClawChatViewModel) throws {
        let event = try JSONDecoder().decode(OpenClawChatEventPayload.self, from: Data(json.utf8))
        model.handleTransportEvent(.chat(event))
    }

    @Test func `startup status is scoped to the selected run and session`() throws {
        let model = self.model()
        defer { model.clearPendingRuns() }
        try self.chat(
            #"{"runId":"r","sessionKey":"main","state":"status","phase":"starting_model","seq":3}"#,
            model: model)
        #expect(model.runStartupStatus == "Waiting for a response…")
        try self.chat(
            #"""
            {
              "runId": "other",
              "sessionKey": "main",
              "state": "status",
              "phase": "preparing_context",
              "seq": 9
            }
            """#,
            model: model)
        try self.chat(
            #"""
            {
              "runId": "other",
              "sessionKey": "elsewhere",
              "state": "status",
              "phase": "preparing_context",
              "seq": 10
            }
            """#,
            model: model)
        let unrelated = try JSONDecoder().decode(OpenClawAgentEventPayload.self, from: Data(
            #"{"runId":"other","seq":11,"stream":"assistant","data":{"text":"Unrelated output"}}"#.utf8))
        model.handleTransportEvent(.agent(unrelated))
        #expect(model.runStartupStatus == "Waiting for a response…")
        let usage = try JSONDecoder().decode(OpenClawAgentEventPayload.self, from: Data(
            #"{"runId":"r","seq":12,"stream":"usage","data":{}}"#.utf8))
        model.handleTransportEvent(.agent(usage))
        #expect(model.runStartupStatus == "Waiting for a response…")
        model.clearStreamingActivity()
        #expect(model.runStartupStatus == nil)
    }

    @Test func `first output clears startup and only a newer sequenced retry can restore it`() throws {
        let model = self.model()
        defer { model.clearPendingRuns() }
        try self.chat(
            #"{"runId":"r","sessionKey":"main","state":"status","phase":"starting_model","seq":3}"#,
            model: model)
        try self.chat(
            #"""
            {
              "runId": "r",
              "sessionKey": "main",
              "state": "delta",
              "message": {
                "role": "assistant",
                "content": [
                  {
                    "type": "text",
                    "text": "Hello"
                  }
                ]
              }
            }
            """#,
            model: model)
        #expect(model.streamingAssistantText == "Hello")
        #expect(model.runStartupStatus == nil)
        try self.chat(
            #"""
            {
              "runId": "r",
              "sessionKey": "main",
              "state": "status",
              "phase": "preparing_context",
              "seq": 8
            }
            """#,
            model: model)
        #expect(model.runStartupStatus == nil)
        try self.chat(
            #"""
            {
              "runId": "r",
              "sessionKey": "main",
              "state": "status",
              "phase": "starting_model",
              "seq": 2,
              "retry": {
                "attempt": 1,
                "maxAttempts": 3
              }
            }
            """#,
            model: model)
        try self.chat(
            #"""
            {
              "runId": "r",
              "sessionKey": "main",
              "state": "status",
              "phase": "starting_model",
              "retry": {
                "attempt": 1,
                "maxAttempts": 3
              }
            }
            """#,
            model: model)
        #expect(model.runStartupStatus == nil)
        try self.chat(
            #"""
            {
              "runId": "r",
              "sessionKey": "main",
              "state": "status",
              "phase": "starting_model",
              "seq": 9,
              "retry": {
                "attempt": 2,
                "maxAttempts": 3
              }
            }
            """#,
            model: model)
        #expect(model.runStartupStatus == "Retrying… 2/3")
        let output = try JSONDecoder().decode(OpenClawAgentEventPayload.self, from: Data(
            #"{"runId":"r","seq":10,"stream":"assistant","data":{"text":"Recovered"}}"#.utf8))
        model.handleTransportEvent(.agent(output))
        #expect(model.runStartupStatus == nil)
        try self.chat(
            #"""
            {
              "runId": "r",
              "sessionKey": "main",
              "state": "status",
              "phase": "starting_model",
              "seq": 9,
              "retry": {
                "attempt": 2,
                "maxAttempts": 3
              }
            }
            """#,
            model: model)
        #expect(model.runStartupStatus == nil)
    }

    #if os(iOS)
    @Test func `live reasoning clears a reported startup phase`() throws {
        let model = self.model()
        defer { model.clearPendingRuns() }
        try self.agent(
            #"{"runId":"r","seq":1,"stream":"run_status","data":{"phase":"starting_model"}}"#, model: model)
        try self.agent(#"{"runId":"other","seq":2,"stream":"thinking","data":{"delta":"Checking"}}"#, model: model)
        try self.agent(#"{"runId":"r","seq":3,"stream":"thinking","data":{"phase":"persisted"}}"#, model: model)
        #expect(model.runStartupStatus == "Waiting for a response…")
        try self.agent(#"{"runId":"r","seq":4,"stream":"thinking","data":{"progressTokens":10}}"#, model: model)
        #expect(model.runStartupStatus == nil)
    }
    #endif

    #if os(iOS)
    @Test func `a plain turn shows its phases, then Thinking for reasoning, then nothing under the answer`() throws {
        let model = self.model()
        defer { model.clearPendingRuns() }
        // Before the Gateway reports anything, the claw shows alone: no “Thinking” ahead of the phases.
        #expect(model.runWorkingLabel == nil)
        var labels: [String?] = []
        for phase in ["preparing_workspace", "preparing_context", "starting_model"] {
            try self.agent(
                #"{"runId":"r","seq":\#(labels.count + 1),"stream":"run_status","data":{"phase":"\#(phase)"}}"#,
                model: model)
            labels.append(model.runWorkingLabel)
        }
        #expect(labels == ["Preparing workspace…", "Preparing this turn…", "Waiting for a response…"])
        try self.agent(#"{"runId":"r","seq":4,"stream":"thinking","data":{"delta":"Checking"}}"#, model: model)
        #expect(model.runWorkingLabel == "Thinking")
        try self.agent(#"{"runId":"r","seq":5,"stream":"assistant","data":{"text":"Oi"}}"#, model: model)
        #expect(model.runWorkingLabel == nil)
        // A chat delta has no agent sequence and keeps the answer state.
        let delta = #"{"role":"assistant","content":[{"type":"text","text":"Oi, Victor."}]}"#
        try self.chat(#"{"runId":"r","sessionKey":"main","state":"delta","message":\#(delta)}"#, model: model)
        #expect(model.runWorkingLabel == nil)
        #expect(model.runStartup?.seq == 5)
    }

    @Test func `between tool calls the line says Thinking until answer text arrives`() throws {
        let model = self.model()
        defer { model.clearPendingRuns() }
        try self.agent(#"{"runId":"r","seq":1,"stream":"assistant","data":{"text":"Let me look."}}"#, model: model)
        #expect(model.runWorkingLabel == nil)
        try self.agent(
            #"{"runId":"r","seq":2,"stream":"tool","data":{"phase":"start","name":"read","toolCallId":"t"}}"#,
            model: model)
        try self.agent(
            #"{"runId":"r","seq":3,"stream":"tool","data":{"phase":"result","name":"read","toolCallId":"t"}}"#,
            model: model)
        #expect(model.runWorkingLabel == "Thinking")
        try self.agent(#"{"runId":"r","seq":4,"stream":"assistant","data":{"text":"Found it."}}"#, model: model)
        #expect(model.runWorkingLabel == nil)
    }
    #endif

    private func agent(_ json: String, model: OpenClawChatViewModel) throws {
        try model.handleTransportEvent(.agent(JSONDecoder().decode(
            OpenClawAgentEventPayload.self, from: Data(json.utf8))))
    }

    private func replay(_ json: String, text: String = "", model: OpenClawChatViewModel) throws {
        let events = try JSONDecoder().decode([OpenClawAgentEventPayload].self, from: Data(json.utf8))
        let payload = OpenClawChatHistoryPayload(
            sessionKey: "main",
            sessionId: nil,
            messages: [],
            thinkingLevel: nil,
            inFlightRun: .init(runId: "r", text: text, events: events))
        #expect(model.applyHistoryPayload(
            payload,
            for: model.beginHistoryRequest(),
            preservingOptimisticLocalMessages: true,
            decodedMessages: []))
    }

    @Test func `opening a chat mid-reply keeps what woke it`() throws {
        let model = self.model()
        defer { model.clearPendingRuns() }
        let events = #"""
        [{"runId":"r","seq":1,"ts":1000,"stream":"lifecycle",
          "data":{"phase":"start","continuation":{"source":"exec"}}}]
        """#
        try self.replay(events, model: model)
        let wake = try #require(model.liveWake)
        #expect(wake.runID == "r" && wake.source == "exec" && wake.at == 1000)
        try self.replay(events, model: model)
        #expect(model.liveWake == wake)
    }

    @Test func `history restores startup and orders replayed output before retry`() throws {
        let model = self.model()
        defer { model.clearPendingRuns() }
        try self.replay(
            #"[{"runId":"r","seq":3,"stream":"run_status","data":{"phase":"starting_model"}}]"#,
            model: model)
        #expect(model.runStartupStatus == "Waiting for a response…")
        try self.replay(
            #"""
            [
              {
                "runId": "r",
                "seq": 5,
                "stream": "run_status",
                "data": {
                  "phase": "retrying",
                  "attempt": 2,
                  "maxAttempts": 4
                }
              },
              {
                "runId": "r",
                "seq": 4,
                "stream": "assistant",
                "data": {
                  "text": "Earlier output"
                }
              }
            ]
            """#,
            model: model)
        #expect(model.runStartupStatus == "Retrying… 2/4")
        try self.replay(
            #"[{"runId":"r","seq":6,"stream":"assistant","data":{}}]"#,
            model: model)
        #expect(model.runStartupStatus == nil)
        try self.chat(
            #"""
            {
              "runId": "r",
              "sessionKey": "main",
              "state": "status",
              "phase": "starting_model",
              "seq": 5,
              "retry": {
                "attempt": 2,
                "maxAttempts": 4
              }
            }
            """#,
            model: model)
        #expect(model.runStartupStatus == nil)
    }

    @Test func `buffered history cannot clear a newer live retry`() throws {
        let model = self.model()
        defer { model.clearPendingRuns() }
        try self.chat(
            #"""
            {
              "runId": "r",
              "sessionKey": "main",
              "state": "status",
              "phase": "starting_model",
              "seq": 10,
              "retry": {
                "attempt": 2,
                "maxAttempts": 4
              }
            }
            """#,
            model: model)
        try self.replay("[]", text: "Old buffered text", model: model)
        #expect(model.runStartupStatus == "Retrying… 2/4")
        try self.replay(
            #"[{"runId":"r","seq":8,"stream":"assistant","data":{}}]"#,
            text: "Old buffered text",
            model: model)
        #expect(model.runStartupStatus == "Retrying… 2/4")
        try self.replay(
            #"[{"runId":"r","seq":11,"stream":"assistant","data":{}}]"#,
            model: model)
        #expect(model.runStartupStatus == nil)
    }

    @Test func `ignored events and bookkeeping preserve startup until visible activity`() throws {
        let model = self.model()
        defer { model.clearPendingRuns() }
        model.progressCardStoreAvailable = true
        try self.chat(
            #"{"runId":"r","sessionKey":"main","state":"status","phase":"starting_model","seq":3}"#,
            model: model)
        for json in [
            #"""
            {
              "runId": "r",
              "seq": 4,
              "stream": "item",
              "data": {
                "kind": "tool",
                "phase": "start",
                "itemId": "hidden",
                "title": "Hidden",
                "suppressChannelProgress": true
              }
            }
            """#,
            #"{"runId":"r","seq":5,"stream":"item","data":{"kind":"tool"}}"#,
            #"{"runId":"r","seq":6,"stream":"plan","data":{"phase":"update","steps":["Do work"]}}"#,
            #"{"runId":"r","seq":7,"stream":"assistant","data":{"text":""}}"#,
            #"{"runId":"r","seq":8,"stream":"tool","data":{"phase":"start"}}"#,
            #"""
            {
              "runId": "r",
              "seq": 9,
              "stream": "item",
              "data": {
                "kind": "preamble",
                "phase": "update",
                "progressText": "Growing preview"
              }
            }
            """#,
            #"{"runId":"r","seq":10,"stream":"lifecycle","data":{"phase":"start"}}"#,
        ] {
            try self.agent(json, model: model)
            #expect(model.runStartupStatus == "Waiting for a response…")
        }
        try self.chat(
            #"{"runId":"r","sessionKey":"main","state":"delta"}"#,
            model: model)
        #expect(model.runStartupStatus == "Waiting for a response…")
        try self.agent(
            #"""
            {
              "runId": "r",
              "seq": 11,
              "stream": "item",
              "data": {
                "kind": "tool",
                "phase": "start",
                "itemId": "visible",
                "title": "Read file"
              }
            }
            """#,
            model: model)
        #expect(model.runStartupStatus == nil)
    }

    @Test func `a run another client started is taken up at its first status`() throws {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: ToolResultIngestionTransport())
        defer { model.clearPendingRuns() }
        model.activeSessionRunIDs = ["r"]
        try self.chat(
            #"{"runId":"r","sessionKey":"main","state":"status","phase":"starting_model","seq":3}"#,
            model: model)
        #expect(model.pendingRuns == ["r"])
        #expect(model.runStartupStatus == "Waiting for a response…")
        #expect(model.streamingAssistantText == nil)
        try self.agent(
            #"{"runId":"r","seq":4,"stream":"tool","data":{"phase":"start","name":"read","toolCallId":"t"}}"#,
            model: model)
        #expect(model.turnToolCallsById["t"]?.runID == "r")
        #expect(model.runStartupStatus == nil)
        #expect(model.streamingAssistantText == nil)
    }

    @Test func `a status for another session takes up nothing`() throws {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: ToolResultIngestionTransport())
        defer { model.clearPendingRuns() }
        try self.chat(
            #"{"runId":"r","sessionKey":"elsewhere","state":"status","phase":"starting_model","seq":3}"#,
            model: model)
        #expect(model.pendingRuns.isEmpty)
        #expect(model.runStartup == nil)
        #expect(model.streamingAssistantText == nil)
    }

    @Test func `selected run replacement and session cleanup discard previous startup`() throws {
        let model = self.model()
        defer { model.clearPendingRuns() }
        try self.chat(
            #"{"runId":"r","sessionKey":"main","state":"status","phase":"starting_model","seq":3}"#,
            model: model)
        model.adoptRun(runId: "next", bufferedText: "")
        #expect(model.runStartupStatus == nil)
        try self.chat(
            #"{"runId":"next","sessionKey":"main","state":"status","phase":"starting_model","seq":1}"#,
            model: model)
        #expect(model.runStartupStatus == "Waiting for a response…")
        model.clearSessionOwnedState()
        #expect(model.runStartupStatus == nil && model.runStartup == nil)
    }

    @Test func `a no-op tool result cannot erase a live retry`() throws {
        let model = self.model()
        defer { model.clearPendingRuns() }
        try self.chat(
            #"""
            {
              "runId": "r",
              "sessionKey": "main",
              "state": "status",
              "phase": "starting_model",
              "seq": 10,
              "retry": {
                "attempt": 2,
                "maxAttempts": 4
              }
            }
            """#,
            model: model)
        try self.agent(
            #"{"runId":"r","seq":11,"stream":"tool","data":{"phase":"result","name":"read","toolCallId":"unknown"}}"#,
            model: model)
        #expect(model.runStartupStatus == "Retrying… 2/4")
        try self.agent(
            #"{"runId":"r","seq":12,"stream":"tool","data":{"phase":"start","name":"read","toolCallId":"known"}}"#,
            model: model)
        #expect(model.runStartupStatus == nil)
        try self.chat(
            #"""
            {
              "runId": "r",
              "sessionKey": "main",
              "state": "status",
              "phase": "starting_model",
              "seq": 13,
              "retry": {
                "attempt": 3,
                "maxAttempts": 4
              }
            }
            """#,
            model: model)
        try self.agent(
            #"{"runId":"r","seq":14,"stream":"tool","data":{"phase":"result","name":"read","toolCallId":"known"}}"#,
            model: model)
        #expect(model.runStartupStatus == nil)
    }
}
