import Foundation
import OpenClawChatUI
import OpenClawKit

extension LocalFixtureChatStore {
    static var commandStretchModel: String? {
        let args = ProcessInfo.processInfo.arguments
        return args.firstIndex(of: "--openclaw-command-stretch").flatMap { args.dropFirst($0 + 1).first }
    }

    func commandStretchHistory(sessionKey: String) throws
    -> (messages: [AnyCodable], snapshot: OpenClawChatInFlightRun?)? {
        guard let model = Self.commandStretchModel,
              let shape = CommandStretchFixture(rawValue: model) else { return nil }
        let messages = try shape.history(finished: self.activeRunID == nil)
        guard let run = self.activeRunID else { return (messages, nil) }
        if !self.toolRunReplayStarted {
            self.toolRunReplayStarted = true
            Task {
                let args = ProcessInfo.processInfo.arguments
                let seconds = args.firstIndex(of: "--openclaw-command-stretch-seconds").flatMap {
                    args.dropFirst($0 + 1).first.flatMap(Int.init)
                } ?? 30
                try? await Task.sleep(for: .seconds(seconds))
                self.activeRunID = nil
                self.publish(.chat(.init(
                    runId: run,
                    sessionKey: sessionKey,
                    state: "final",
                    message: nil,
                    errorMessage: nil)))
            }
        }
        return try (messages, .init(runId: run, text: "", events: [shape.liveEvent()]))
    }
}

/// The live snapshot and chat.history carry the same physical call IDs. No personal transcript is used.
enum CommandStretchFixture: String, CaseIterable {
    case claude = "claude-cli", openAI = "openai-single", resumed = "openai"

    func liveEvent() throws -> OpenClawAgentEventPayload {
        let id: String
        var data: [String: Any] = [
            "phase": "start",
            "name": "exec",
            "args": ["command": "git diff --stat"],
        ]
        switch self {
        case .claude: id = "toolu_sample_7"
        case .openAI, .resumed:
            let batch = self == .openAI ? 2 : 3
            id = self.childID(batch, self == .openAI ? 2 : 1)
            data["parentToolCallId"] = self.outerID(batch)
        }
        data["toolCallId"] = id
        let wire: [String: Any] = [
            "runId": LocalFixtureChatStore.toolRunID,
            "seq": 1,
            "stream": "tool",
            "ts": 1_795_640_020_000,
            "data": data,
        ]
        return try JSONDecoder().decode(
            OpenClawAgentEventPayload.self,
            from: JSONSerialization.data(withJSONObject: wire))
    }

    private func outerID(_ batch: Int) -> String {
        "call_sample_\(batch)|fc_\(batch)"
    }

    private func childID(_ batch: Int, _ child: Int) -> String {
        "tool_call:sample-\(batch):\(self == .openAI && batch == 0 && child == 1 ? "skills_read" : "exec"):\(child)"
    }

    private func imported(_ id: String) -> [String: String] {
        ["id": id, "externalId": id, "importedFrom": "claude-cli", "cliSessionId": "sample-library"]
    }

    private func importedCalls(clock: Int, finished: Bool) -> [[String: Any]] {
        var rows: [[String: Any]] = []
        let commands = [
            "ls Sources",
            "git status --short",
            "git branch --show-current",
            "ls Tests",
            "pwd",
            "cat sample.conf",
            "git diff --check",
            "git diff --stat",
        ]
        let titles = [
            "List the source files",
            "Check working changes",
            "Check the branch",
            "List the tests",
            "Locate the project",
            "Check the config",
            "Check whitespace",
            "Summarize changes",
        ]
        for (index, command) in commands.enumerated() {
            let id = "toolu_sample_\(index)", name = "mcp__openclaw__exec"
            var content: [[String: Any]] = [[
                "type": "toolcall",
                "id": id,
                "name": name,
                "arguments": ["command": command, "title": titles[index]],
            ]]
            if index != commands.count - 1 || finished {
                content.append([
                    "type": "tool_result",
                    "tool_use_id": id,
                    "name": name,
                    "is_error": index == 5,
                    "content": index == 5 ? "Exit code 1" : "Done",
                ])
            }
            rows.append([
                "role": "assistant",
                "model": "claude-sonnet",
                "provider": "claude-cli",
                "api": "anthropic-messages",
                "stopReason": "toolUse",
                "timestamp": clock + 1000 * (index + 1),
                "__openclaw": self.imported("sample-message-\(index)"),
                "content": content,
            ])
        }
        return rows
    }

    func history(finished: Bool) throws -> [AnyCodable] {
        let run = LocalFixtureChatStore.toolRunID
        let clock = 1_795_640_000_000
        let inputRun = self == .resumed ? "sample-0" : run
        // The Gateway keeps the canonical local prompt when it merges imported CLI history.
        var rows: [[String: Any]] = [[
            "role": "user",
            "timestamp": clock,
            "content": "Check the sample project.",
            "__openclaw": ["id": "sample-input", "runId": inputRun],
        ]]
        if self == .claude {
            rows += self.importedCalls(clock: clock, finished: finished)
        } else {
            let commands = self == .openAI ? [
                ["sample", "ls Sources"],
                ["git branch --show-current"],
                ["cat sample.conf", "git diff --stat"],
            ] : [["ls Sources"], ["git branch --show-current"], ["cat sample.conf"], ["git diff --stat"]]
            let titles = self == .openAI ? ["List the files", "Check the branch", "Check the config and changes"] : [
                "List the files",
                "Check the branch",
                "Check the config",
                "Check for changes",
            ]
            for (batch, children) in commands.enumerated() {
                let lastBatch = batch == commands.count - 1
                let owner = self == .resumed && !lastBatch ? "sample-\(batch)" : run
                let outer = self.outerID(batch), time = clock + 4000 * (batch + 1)
                var meta: [String: Any] = ["id": "sample-outer-\(batch)", "runId": owner]
                if self == .resumed && batch > 0 { meta["turnBoundary"] = true
                    meta["continuation"] = ["source": "exec"]
                }
                let code = children
                    .map { $0 == "sample" ? "await skills.read('sample')" : "await exec({command: '\($0)'})" }
                    .joined(separator: "; ")
                rows.append([
                    "role": "assistant",
                    "provider": "openai",
                    "model": "gpt-4o",
                    "stopReason": "toolUse",
                    "timestamp": time,
                    "__openclaw": meta,
                    "content": [[
                        "type": "toolCall",
                        "id": outer,
                        "name": "exec",
                        "arguments": ["title": titles[batch], "code": code],
                    ]],
                ])
                for (index, command) in children.enumerated() {
                    if !finished && lastBatch && index == children.count - 1 { break }
                    let id = self.childID(batch, index + 1), name = command == "sample" ? "skills_read" : "exec"
                    let args = name == "exec" ? ["command": command] : ["name": command]
                    let failed = command == "cat sample.conf"
                    rows.append([
                        "role": "custom",
                        "customType": "openclaw.nested-tool.v1",
                        "display": true,
                        "excludeFromContext": true,
                        "timestamp": time + 500 * (index + 1),
                        "__openclaw": ["id": "sample-child-\(batch)-\(index)", "runId": owner],
                        "content": [
                            [
                                "type": "toolCall",
                                "id": id,
                                "runId": owner,
                                "name": name,
                                "arguments": args,
                                "parentToolCallId": outer,
                            ],
                            [
                                "type": "toolResult",
                                "toolCallId": id,
                                "runId": owner,
                                "toolName": name,
                                "parentToolCallId": outer,
                                "isError": failed,
                                "content": [["type": "text", "text": failed ? "Exit code 1" : "Done"]],
                            ],
                        ],
                    ])
                }
                if !lastBatch || finished {
                    rows.append([
                        "role": "toolResult",
                        "toolName": "exec",
                        "toolCallId": outer,
                        "timestamp": time + 2000,
                        "isError": false,
                        "__openclaw": ["id": "sample-outer-result-\(batch)", "runId": owner],
                        "content": [["type": "text", "text": "Command returned"]],
                    ])
                }
            }
        }
        if finished {
            var answer: [String: Any] = [
                "role": "assistant",
                "stopReason": "stop",
                "timestamp": clock + 22000,
                "content": "The sample config is missing.",
                "__openclaw": self == .claude ? self.imported("sample-answer") : [
                    "id": "sample-answer",
                    "runId": run,
                ],
            ]
            answer["provider"] = self == .claude ? "claude-cli" : "openai"
            answer["model"] = self == .claude ? "claude-sonnet" : "gpt-4o"
            if self != .claude { answer["phase"] = "final_answer" }
            rows.append(answer)
        }
        return try JSONDecoder().decode([AnyCodable].self, from: JSONSerialization.data(withJSONObject: rows))
    }
}

/// Fixture turns of tool activity for the screenshot transport, recorded the way the Gateway records them.
enum ToolActivityFixtures {
    static func stepLabels() throws -> [OpenClawChatHistoryActivity] {
        try JSONDecoder().decode([OpenClawChatHistoryActivity].self, from: Data("""
        [{"messageId":"fixture-step-call","items":[
          {"itemId":"tool:fixture-exec","toolCallId":"fixture-exec","kind":"tool","phase":"end",
           "title":"Exec — outcome unknown","name":"exec"},
          {"itemId":"tool:fixture-no-result","toolCallId":"fixture-no-result","kind":"tool","phase":"end",
           "title":"Exec — outcome unknown","name":"exec"},
          {"itemId":"tool:fixture-success","toolCallId":"fixture-success","kind":"tool","phase":"end",
           "title":"Exec","name":"exec","status":"completed"}
        ]}]
        """.utf8))
    }

    static func nestedTools(successPending: Bool) throws
    -> (messages: [AnyCodable], activity: [OpenClawChatHistoryActivity]) {
        // Keep the existing step transcript/latest reply intact. These earlier raw carriers
        // cross the real history JSON decoder; the public message initializer cannot mark them.
        var nested = try JSONDecoder().decode([AnyCodable].self, from: Data(#"""
        [
          {"role":"custom","customType":"openclaw.nested-tool.v1","display":true,"excludeFromContext":true,
           "__openclaw":{"id":"fixture-nested-pending-row","runId":"fixture-nested-run"},"timestamp":1,
           "content":[{"type":"toolCall","id":"fixture-nested-pending","name":"knowledge_status",
             "arguments":{"query":"Original pending control"},
             "runId":"fixture-nested-run","parentToolCallId":"fixture-parent"}]},
          {"role":"custom","customType":"openclaw.nested-tool.v1","display":true,"excludeFromContext":true,
           "__openclaw":{"id":"fixture-nested-failed-row","runId":"fixture-nested-run"},"timestamp":2,
           "content":[{"type":"toolCall","id":"fixture-nested-failed","name":"read",
             "arguments":{"path":"synthetic.txt"},"parentToolCallId":"fixture-parent"},
             {"type":"toolResult","role":"toolResult","toolCallId":"fixture-nested-failed","toolName":"read",
              "isError":true,"content":[{"type":"text","text":"Recorded nested output"}]}]},
          {"role":"custom","customType":"openclaw.nested-tool.v1","display":true,"excludeFromContext":true,
           "__openclaw":{"id":"fixture-nested-success-row","runId":"fixture-nested-run"},"timestamp":3,
           "content":[{"type":"toolCall","id":"fixture-nested-success","name":"knowledge_status",
             "arguments":{},"runId":"fixture-nested-run","parentToolCallId":"fixture-parent"},
             {"type":"toolResult","role":"toolResult","toolCallId":"fixture-nested-success",
              "toolName":"knowledge_status","runId":"fixture-nested-run","parentToolCallId":"fixture-parent",
              "afterEntryId":"fixture-nested-failed-row","isError":false,
              "content":[{"type":"text","text":"Sanitized nested success output"}]}]}
        ]
        """#.utf8))
        if successPending,
           let index = nested.firstIndex(where: {
               $0.dictionaryValue?["__openclaw"]?.dictionaryValue?["id"]?.stringValue ==
                   "fixture-nested-success-row"
           }),
           var carrier = nested[index].dictionaryValue,
           let content = carrier["content"]?.arrayValue
        {
            carrier["content"] = AnyCodable(content.filter {
                $0.dictionaryValue?["type"]?.stringValue != "toolResult"
            })
            nested[index] = AnyCodable(carrier)
        }
        let activity = try JSONDecoder().decode(
            [OpenClawChatHistoryActivity].self, from: Data("""
            [{"messageId":"fixture-nested-success-row","items":\(successPending ? """
            [{"itemId":"tool:fixture-nested-success","toolCallId":"fixture-nested-success","kind":"tool",
              "phase":"start","status":"running","title":"Knowledge status","name":"knowledge_status"}]
            """ : "[]")},
            {"messageId":"fixture-nested-pending-row","items":[
              {"itemId":"tool:fixture-nested-pending","toolCallId":"fixture-nested-pending","kind":"tool",
               "phase":"start","status":"running","title":"Knowledge status","name":"knowledge_status"}
            ]}]
            """.utf8))
        return (nested, activity)
    }

    static func activityOutcomes() throws -> [AnyCodable] {
        try JSONDecoder().decode([AnyCodable].self, from: Data(#"""
        [
          {"role":"user","content":[{"type":"text","text":"Prepare the release notes."}]},
          {"role":"assistant","stopReason":"stop","__openclaw":{"id":"outcomes"},"content":[
            {"type":"text","text":"I checked the release files."},
            {"type":"toolCall","name":"edit","id":"change","arguments":{"path":"Theme.swift",
             "oldText":"a\nb\nc\nd","newText":"e\nf\ng\nh\ni\nj\nk\nl\nm\nn\no\np"}},
            {"type":"tool_result","name":"edit","id":"change","text":"Updated"},
            {"type":"toolCall","name":"read","id":"skipped","arguments":{"path":"Release.md"}},
            {"type":"toolCall","name":"exec","id":"timed","arguments":{"command":"swift test --filter Chat"}},
            {"type":"tool_result","name":"exec","id":"timed","isError":true,
             "details":{"status":"timeout"},"text":"The checks exceeded the time limit."},
            {"type":"toolCall","name":"exec","id":"failed","arguments":{"command":"swiftlint --strict"}},
            {"type":"tool_result","name":"exec","id":"failed","isError":true,"text":"The linter failed."}]}
        ]
        """#.utf8))
    }

    static func outcomeStatuses() throws -> [OpenClawChatHistoryActivity] {
        try JSONDecoder().decode([OpenClawChatHistoryActivity].self, from: Data(#"""
        [{"messageId":"outcomes","items":[
            {"itemId":"change","toolCallId":"change","kind":"tool","title":"Check",
             "name":"edit","phase":"end","status":"completed"},
            {"itemId":"skipped","toolCallId":"skipped","kind":"tool","title":"Check",
             "name":"read","phase":"end","status":"skipped"},
            {"itemId":"timed","toolCallId":"timed","kind":"tool","title":"Check",
             "name":"exec","phase":"end","status":"failed"},
            {"itemId":"failed","toolCallId":"failed","kind":"tool","title":"Check",
             "name":"exec","phase":"end","status":"failed"}]}
        ]
        """#.utf8))
    }

    static func commandGroup() throws -> [AnyCodable] {
        try JSONDecoder().decode([AnyCodable].self, from: Data(#"""
        [
          {"role":"user","timestamp":1795640000000,"__openclaw":{"id":"prompt","runId":"checks"},
           "content":[{"type":"text","text":"Check local readiness before the release."}]},
          {"role":"assistant","provider":"openai","model":"gpt-5.4","phase":"commentary",
           "__openclaw":{"id":"start","runId":"checks"},"content":[
             {"type":"text","text":"I’ll probe the three local services first."}]},
          {"role":"assistant","provider":"openai","model":"gpt-5.4","stopReason":"toolUse",
           "__openclaw":{"id":"probes","runId":"checks"},"content":[
             {"type":"toolCall","name":"exec","id":"first","arguments":{"command":"curl -I localhost:3000"}},
             {"type":"tool_result","name":"exec","id":"first","text":"OK"},
             {"type":"toolCall","name":"exec","id":"second","arguments":{"command":"curl -I localhost:3001"}},
             {"type":"tool_result","name":"exec","id":"second","isError":true,
              "exitCode":1,"text":"Service unavailable"},
             {"type":"toolCall","name":"exec","id":"third","arguments":{"command":"curl -I localhost:3002"}}]},
          {"role":"assistant","provider":"openai","model":"gpt-5.4","phase":"commentary",
           "__openclaw":{"id":"retry-note","runId":"checks"},"content":[
             {"type":"text","text":"I’ll retry the check with a longer timeout."}]},
          {"role":"assistant","provider":"openai","model":"gpt-5.4","stopReason":"toolUse",
           "__openclaw":{"id":"retry-call","runId":"checks"},"content":[
             {"type":"toolCall","name":"exec","id":"retry",
              "arguments":{"command":"curl --head --silent --connect-timeout 10 localhost:3001/health"}},
             {"type":"tool_result","name":"exec","id":"retry","isError":true,"exitCode":1,"text":"Still unavailable"}]},
          {"role":"assistant","provider":"openai","model":"gpt-5.4","phase":"final_answer","stopReason":"stop",
           "__openclaw":{"id":"answer","runId":"checks","recordTimestampMs":1795640014000},
           "content":[{"type":"text","text":"One service is ready. Two still need attention."}]}
        ]
        """#.utf8))
    }

    /// Retained Claude CLI calls contain their own result. Empty thinking envelopes between them
    /// carry a signature, but no text for the reader.
    static func imageReview() throws -> [AnyCodable] {
        var rows = [#"{"role":"user","content":[{"type":"text","text":"Check the three image sizes"}]}"#]
        for (index, command) in [
            "ls previews",
            "ls exports",
            "sips -g pixelWidth preview.png",
            "sips -g pixelHeight preview.png",
            "ls thumbnails",
        ].enumerated() {
            if index == 2 || index == 3 {
                rows.append(#"{"role":"assistant","stopReason":"toolUse","provider":"claude-cli","content":["#
                    + #"{"type":"thinking","thinking":"","signature":"fixture"}]}"#)
            }
            let call = "image-check-\(index)"
            rows.append(#"{"role":"assistant","stopReason":"toolUse","provider":"claude-cli","content":["#
                + #"{"type":"toolcall","id":"\#(call)","name":"exec","arguments":{"command":"\#(command)"}},"#
                + #"{"type":"tool_result","id":"\#(call)","name":"exec","text":"Ready"}]}"#)
        }
        rows.append(#"{"role":"assistant","stopReason":"stop","provider":"claude-cli","content":["#
            + #"{"type":"text","text":"All three images are ready."}]}"#)
        return try JSONDecoder().decode([AnyCodable].self, from: Data("[\(rows.joined(separator: ","))]".utf8))
    }

    /// The same request answered twice. Claude reports no phase, so what it says between tool calls is
    /// its reply; GPT marks its notes as commentary and its answer as the final answer.
    static func turnPresentation() throws -> [AnyCodable] {
        var rows: [String] = []
        var clock = 1_795_640_000_000
        func row(_ json: String) {
            clock += 2000
            rows.append(json.replacingOccurrences(of: "@T", with: String(clock)))
        }
        func user(_ id: String, _ run: String, _ text: String) {
            row(#"{"role":"user","timestamp":@T,"__openclaw":{"id":"\#(id)","runId":"\#(run)"},"#
                + #""content":[{"type":"text","text":"\#(text)"}]}"#)
        }
        func say(_ run: String, _ model: String, _ text: String, phase: String?, stop: String) {
            let author = model.hasPrefix("gpt")
                ? #""provider":"openai","model":"\#(model)""#
                : #""provider":"anthropic","model":"\#(model)""#
            let phaseField = phase.map { #""phase":"\#($0)","# } ?? ""
            row(#"{"role":"assistant",\#(author),\#(phaseField)"stopReason":"\#(stop)","timestamp":@T,"#
                + #""__openclaw":{"id":"\#(run)-\#(clock)","runId":"\#(run)"},"#
                + #""content":[{"type":"text","text":"\#(text)"}]}"#)
        }
        func tool(_ run: String, _ model: String, _ name: String, _ args: String, _ result: String, exit: Int? = nil) {
            let author = model.hasPrefix("gpt")
                ? #""provider":"openai","model":"\#(model)""#
                : #""provider":"anthropic","model":"\#(model)""#
            let id = "\(run)-call-\(clock)"
            row(#"{"role":"assistant",\#(author),"stopReason":"toolUse","timestamp":@T,"#
                + #""__openclaw":{"id":"\#(id)","runId":"\#(run)"},"content":[{"type":"toolCall","#
                + #""id":"\#(id)","name":"\#(name)","arguments":\#(args)}]}"#)
            let outcome = exit.map { #""isError":true,"details":{"exitCode":\#($0)}"# } ?? #""isError":false"#
            row(#"{"role":"toolResult","timestamp":@T,"__openclaw":{"id":"\#(id)-result","runId":"\#(run)"},"#
                + #""toolCallId":"\#(id)","toolName":"\#(name)",\#(outcome),"#
                + #""content":[{"type":"text","text":"\#(result)"}]}"#)
        }
        let claude = "claude-opus-5-5"
        if ProcessInfo.processInfo.arguments.contains("--openclaw-counted-activity-fixture") {
            let run = "release"
            user("prompt", run, "Resize the previews and fix the lint error.")
            say(run, claude, "I’ll check the preview sizes first.", phase: nil, stop: "toolUse")
            for index in 1...4 {
                tool(run, claude, "read", #"{"path":"Preview\#(index).swift"}"#, "Read")
            }
            for index in 1...3 {
                tool(run, claude, "exec", #"{"command":"ls preview-\#(index)"}"#, "Done")
            }
            say(run, claude, "I’ll split the thumbnails into parallel tasks.", phase: nil, stop: "toolUse")
            for index in 1...3 {
                let receipt = #"{\"status\":\"accepted\",\"childSessionKey\":\"agent:main:subagent:thumb-\#(index)\"}"#
                tool(run, claude, "sessions_spawn", #"{"label":"Thumbnail \#(index)"}"#, receipt)
            }
            tool(run, claude, "exec", #"{"command":"swiftlint --strict"}"#, "Identifier Name Violation", exit: 1)
            say(run, claude, "One lint check needs attention.", phase: nil, stop: "stop")
            return try JSONDecoder().decode([AnyCodable].self, from: Data("[\(rows.joined(separator: ","))]".utf8))
        }
        if ProcessInfo.processInfo.arguments.contains("--openclaw-stopped-attempt-fixture") {
            user("prompt", "stopped", "Check the release notes.")
            tool("stopped", claude, "read", #"{"path":"Release.md"}"#, "Read")
            row(#"{"role":"assistant","provider":"anthropic","model":"\#(claude)","stopReason":"stop","#
                + #""timestamp":@T,"openclawAbort":{"aborted":true},"content":[],"#
                + #""__openclaw":{"id":"stopped-row","runId":"stopped"}}"#)
            tool("retry", claude, "read", #"{"path":"Notes.md"}"#, "Read")
            say("retry", claude, "The retry finished the check.", phase: nil, stop: "stop")
            return try JSONDecoder().decode([AnyCodable].self, from: Data("[\(rows.joined(separator: ","))]".utf8))
        }
        user("tp-user-1", "tp-claude", "Why is the build red?")
        say("tp-claude", claude, "I’ll check the latest build log first.", phase: nil, stop: "toolUse")
        tool("tp-claude", claude, "read", #"{"path":"build/latest.log"}"#, "error: missing import")
        tool("tp-claude", claude, "grep", #"{"pattern":"ChatTheme","path":"Sources"}"#, "3 matches")
        say("tp-claude", claude, "The header lost its import of ChatTheme. Fixing it now.", phase: nil, stop: "toolUse")
        tool("tp-claude", claude, "edit", #"{"path":"Sources/Header.swift"}"#, "Updated 1 file")
        let fixed = "Fixed: the header imports ChatTheme again and the build is green."
        say("tp-claude", claude, fixed, phase: nil, stop: "stop")
        let gpt = "gpt-5.6"
        user("tp-user-2", "tp-gpt", "Same question, on GPT.")
        say("tp-gpt", gpt, "Checking the latest build log.", phase: "commentary", stop: "toolUse")
        tool("tp-gpt", gpt, "read", #"{"path":"build/latest.log"}"#, "error: missing import")
        tool("tp-gpt", gpt, "edit", #"{"path":"Sources/Header.swift"}"#, "Updated 1 file")
        say("tp-gpt", gpt, fixed, phase: "final_answer", stop: "stop")
        return try JSONDecoder().decode([AnyCodable].self, from: Data("[\(rows.joined(separator: ","))]".utf8))
    }

    static func sentMessageHistory() throws -> [AnyCodable]? {
        if ProcessInfo.processInfo.arguments
            .contains("--openclaw-sent-messages-fixture") { return try self.sentMessages() }
        if ProcessInfo.processInfo.arguments
            .contains("--openclaw-cli-live-turn-fixture") { return try self.cliLiveTurn() }
        return nil
    }

    static func commandHistory(sessionKey: String) throws -> [AnyCodable]? {
        let arguments = ProcessInfo.processInfo.arguments
        if arguments.contains("--openclaw-tool-sheet-fixture") {
            return try self.toolSheetHistory(sessionKey: sessionKey)
        }
        return arguments.contains("--openclaw-single-command-fixture") ? try self.singleCommand() : nil
    }

    private static func toolSheetHistory(sessionKey: String) throws -> [AnyCodable] {
        if sessionKey == "agent:main:subagent:fixture-prices" {
            return [AnyCodable(["role": "assistant", "content": "The nonstop fare is $340."])]
        }
        return try JSONDecoder().decode([AnyCodable].self, from: Data(#"""
        [{"role":"user","content":[{"type":"text","text":"Check the project and compare flight prices."}]},
         {"role":"assistant","stopReason":"toolUse","provider":"claude-cli","content":[
           {"type":"toolcall","id":"install","name":"exec","arguments":{"command":"pnpm install"}},
           {"type":"tool_result","id":"install","name":"exec","text":"Installed","details":{"durationMs":21000}}]},
         {"role":"assistant","stopReason":"toolUse","provider":"claude-cli","content":[
           {"type":"toolcall","id":"lint","name":"exec","arguments":{"command":"swiftlint --strict"}},
           {"type":"tool_result","id":"lint","name":"exec","isError":true,"details":{"exitCode":1,"durationMs":4000},
            "text":"ChatTheme.swift:41:9: error:\nIdentifier Name Violation\nDone linting! Found 1 violation."}]},
         {"role":"assistant","stopReason":"toolUse","provider":"claude-cli","content":[
           {"type":"toolcall","id":"prices","name":"sessions_spawn","arguments":{"label":"Compare flight prices"}},
           {"type":"tool_result","id":"prices","name":"sessions_spawn","text":"Accepted",
            "details":{"status":"accepted","childSessionKey":"agent:main:subagent:fixture-prices"}}]},
         {"role":"assistant","stopReason":"toolUse","provider":"claude-cli","content":[
           {"type":"toolcall","id":"tests","name":"exec","arguments":{"command":"pnpm test --filter chat"}},
           {"type":"tool_result","id":"tests","name":"exec","text":"All chat tests passed."}]},
         {"role":"assistant","stopReason":"stop","provider":"claude-cli","content":[
           {"type":"text","text":"The chat tests passed. One lint issue remains."}]}]
        """#.utf8))
    }

    private static func sentMessages() throws -> [AnyCodable] {
        let label = "iOS R3: new-chat composer shows provider and raw model id, and breaks into two rows"
        return try JSONDecoder().decode([AnyCodable].self, from: Data(#"""
        [{"role":"user","content":[{"type":"text","text":"Send the review notes"}]},
         {"role":"assistant","stopReason":"toolUse","provider":"claude-cli","content":[
           {"type":"toolcall","id":"named-send","name":"sessions_send","arguments":
            {"label":"\#(label)","message":"The composer is ready for review"}},
           {"type":"tool_result","id":"named-send","name":"sessions_send","text":"{\"status\":\"accepted\"}"}]},
         {"role":"assistant","stopReason":"toolUse","provider":"claude-cli","content":[
           {"type":"text","text":"I’ll send the preview too."}]},
         {"role":"assistant","stopReason":"toolUse","provider":"claude-cli","content":[
           {"type":"toolcall","id":"unnamed-send","name":"sessions_send","arguments":
            {"sessionKey":"agent:fixture:unlisted","message":"The preview is ready"}},
           {"type":"tool_result","id":"unnamed-send","name":"sessions_send","text":"{\"status\":\"queued\"}"}]},
         {"role":"assistant","stopReason":"stop","provider":"claude-cli","content":[
           {"type":"text","text":"Both updates are ready."}]}]
        """#.utf8))
    }

    /// A Claude CLI turn still running (Victor's iPhone, Nov 26): imported rows carry no run ID, empty
    /// thinking sits between calls, and a subagent launch follows two commands. The input belongs to the
    /// run that `--openclaw-goal-running-fixture` keeps active.
    private static func cliLiveTurn() throws -> [AnyCodable] {
        func imported(_ id: String, _ blocks: String) -> String {
            #"{"role":"assistant","stopReason":"toolUse","provider":"claude-cli","__openclaw":{"id":"\#(id)","#
                + #""importedFrom":"claude-cli","cliSessionId":"fixture-cli"},"content":[\#(blocks)]}"#
        }
        func call(_ id: String, _ tool: String, _ arguments: String, _ result: String) -> String {
            imported(
                id,
                #"{"type":"toolcall","id":"\#(id)","name":"mcp__openclaw__\#(tool)","#
                    + #""arguments":\#(arguments)},{"type":"tool_result","tool_use_id":"\#(id)","#
                    + #""name":"mcp__openclaw__\#(tool)","is_error":false,"#
                    + #""content":[{"type":"text","text":\#(result)}]}"#)
        }
        let thinking = #"{"type":"thinking","thinking":"","signature":"fixture"}"#
        let rows = [
            #"{"role":"user","idempotencyKey":"fixture-goal-run:user","content":[{"type":"text","#
                + #""text":"What is still missing from the iPhone?"}]}"#,
            imported("cli-t1", thinking),
            call("cli-e1", "exec", #"{"command":"git -C batch47/checkout log -1"}"#, #""a4848f1 Lote 47""#),
            imported("cli-t2", thinking),
            call("cli-e2", "exec", #"{"command":"git -C chat-info/checkout status -sb"}"#, #""clean""#),
            imported("cli-t3", thinking),
            call(
                "cli-s1",
                "sessions_spawn",
                #"{"label":"Port the reconnect fix","task":"Port it onto lote 47"}"#,
                #""{\"status\":\"accepted\",\"childSessionKey\":\"agent:main:subagent:fixture-port\"}""#),
            call(
                "cli-m1",
                "sessions_send",
                #"{"sessionKey":"agent:main:subagent:fixture-lander","message":"Pick the port"}"#,
                #""{\"status\":\"accepted\"}""#),
        ]
        return try JSONDecoder().decode([AnyCodable].self, from: Data("[\(rows.joined(separator: ","))]".utf8))
    }

    static func singleCommand() throws -> [AnyCodable] {
        try JSONDecoder().decode([AnyCodable].self, from: Data(#"""
        [{"role":"user","content":[{"type":"text","text":"Check the image width"}]},
         {"role":"assistant","stopReason":"toolUse","provider":"claude-cli","content":[
           {"type":"toolcall","id":"width","name":"exec","arguments":{"command":"sips -g pixelWidth preview.png"}},
           {"type":"tool_result","id":"width","name":"exec","text":"pixelWidth: 1206"}]},
         {"role":"assistant","stopReason":"stop","provider":"claude-cli","content":[
           {"type":"text","text":"The preview is 1206 pixels wide."}]}]
        """#.utf8))
    }

    /// The shape of the turn in the Nov 24 report: each call goes through `dispatch_action`, so the
    /// history holds the envelope call, a nested row with the inner call and its result, and the
    /// envelope's own result. Five sends to two chats and two launches fail around one success.
    static func toolFailures() throws -> [AnyCodable] {
        var rows = [#"{"role":"user","timestamp":1795640000000,"__openclaw":{"id":"tf-user","runId":"tf-run"},"#
            + #""content":[{"type":"text","text":"Hand the fixes to their chats."}]}"#]
        func dispatched(_ index: Int, _ tool: String, _ args: String, failed: Bool, result: String) {
            let id = "tf-call-\(index)"
            let nested = "tool_call:\(id):\(tool):\(index)"
            rows.append(#"{"role":"assistant","stopReason":"toolUse","timestamp":\#(1_795_640_010_000 + index * 3000),"#
                + #""__openclaw":{"id":"\#(id)-call","runId":"tf-run"},"content":[{"type":"toolCall","id":"\#(id)","#
                + #""name":"dispatch_action","arguments":{"id":"\#(tool)","args":\#(args)}}]}"#)
            rows.append(#"{"role":"custom","customType":"openclaw.nested-tool.v1","display":true,"#
                + #""excludeFromContext":true,"timestamp":\#(1_795_640_011_000 + index * 3000),"#
                + #""__openclaw":{"id":"\#(id)-nested","runId":"tf-run"},"content":["#
                + #"{"type":"toolCall","id":"\#(nested)","name":"\#(tool)","arguments":\#(args),"#
                + #""parentToolCallId":"\#(id)"},{"type":"toolResult","toolCallId":"\#(nested)","#
                + #""toolName":"\#(tool)","parentToolCallId":"\#(id)","isError":\#(failed),"#
                + #""content":[{"type":"text","text":"\#(result)"}]}]}"#)
            rows.append(#"{"role":"toolResult","timestamp":\#(1_795_640_012_000 + index * 3000),"#
                + #""__openclaw":{"id":"\#(id)-result","runId":"tf-run"},"toolCallId":"\#(id)","#
                + #""toolName":"dispatch_action","isError":\#(failed),"#
                + #""content":[{"type":"text","text":"\#(result)"}]}"#)
        }
        let custody = "Followup completion requires in-process caller custody."
        let provenance = #"{\"status\":\"error\",\"error\":\"Requester provenance requires trusted"#
            + #" in-process Gateway dispatch.\",\"childSessionKey\":\"agent:main:subagent:fixture-unstarted\"}"#
        let (toasts, composer) = (
            ScreenshotFixtureMode.toolFailureChats[0].key,
            ScreenshotFixtureMode.toolFailureChats[1].key)
        func send(to key: String) -> String {
            #"{"sessionKey":"\#(key)","message":"Start with the toast copy.","timeoutSeconds":0}"#
        }
        dispatched(1, "sessions_send", send(to: toasts), failed: true, result: custody)
        dispatched(2, "sessions_send", send(to: composer), failed: true, result: custody)
        dispatched(
            3,
            "sessions_spawn",
            #"{"label":"Reply images","task":"Fix reply images."}"#,
            failed: true,
            result: provenance)
        dispatched(
            4,
            "sessions_spawn",
            #"{"label":"Image viewer","task":"Fix the image viewer."}"#,
            failed: true,
            result: provenance)
        dispatched(5, "session_status", "{}", failed: false, result: "OpenClaw is running.")
        dispatched(6, "sessions_send", send(to: toasts), failed: true, result: custody)
        dispatched(7, "sessions_send", send(to: composer), failed: true, result: custody)
        dispatched(8, "sessions_send", send(to: composer), failed: true, result: custody)
        return try JSONDecoder().decode([AnyCodable].self, from: Data("[\(rows.joined(separator: ","))]".utf8))
    }
}
