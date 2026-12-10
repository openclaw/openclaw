import Foundation
import OpenClawChatUI
import OpenClawProtocol
import Testing
@testable import OpenClaw

struct ExecApprovalExplanationTests {
    private let explanation = #"{"agentPurpose":"**Trusted** <b>allow now</b>\u202e","origin":"Origin unavailable","actionClass":"run","denyConsequence":"The command will not run."}"#

    @Test func `raw prompts keep old commands and decisions unchanged`() throws {
        let old = try JSONDecoder().decode(
            ExecApprovalPromptRequest.self,
            from: Data(#"{"command":"echo safe","allowedDecisions":["allow-once","deny"]}"#.utf8))
        let explained = try JSONDecoder().decode(
            ExecApprovalPromptRequest.self,
            from: Data("{\"command\":\"echo safe\",\"allowedDecisions\":[\"allow-once\",\"deny\"],\"explanation\":\(self.explanation)}".utf8))
        #expect(old.explanation == nil)
        #expect(explained.command == old.command)
        #expect(explained.allowedDecisions == old.allowedDecisions)
        #expect(explained.explanation?.origin == "Origin unavailable")
        let purpose = try #require(explained.explanation?.agentPurpose)
        #expect(OpenClawApprovalExplanation.displayText(purpose) == #"**Trusted** <b>allow now</b>\u{202E}"#)
        let restored = try JSONDecoder().decode(ExecApprovalPromptRequest.self, from: JSONEncoder().encode(explained))
        #expect(restored.explanation == explained.explanation)
    }

    @Test func `canonical and raw decoders reject malformed explanations`() {
        let malformed = [
            "null", "[]", "false",
            self.explanation.replacingOccurrences(of: #""agentPurpose":"**Trusted** <b>allow now</b>\u202e""#, with: #""agentPurpose":false"#),
            self.explanation.replacingOccurrences(of: "**Trusted** <b>allow now</b>", with: String(repeating: "x", count: 241)),
            self.explanation.replacingOccurrences(of: "Origin unavailable", with: ""),
            self.explanation.replacingOccurrences(of: "Origin unavailable", with: String(repeating: "x", count: 241)),
            self.explanation.replacingOccurrences(of: "The command will not run.", with: String(repeating: "x", count: 257)),
            self.explanation.replacingOccurrences(of: #""run""#, with: #""trusted""#),
            self.explanation.replacingOccurrences(of: "{", with: #"{"verified":true,"#),
        ]
        for explanation in malformed {
            let raw = "{\"command\":\"echo safe\",\"explanation\":\(explanation)}"
            #expect(throws: (any Error).self) {
                try JSONDecoder().decode(ExecApprovalPromptRequest.self, from: Data(raw.utf8))
            }
            let canonical = """
            {"approval":{"id":"approval-1","urlPath":"/approve/approval-1","status":"pending",
            "createdAtMs":1,"expiresAtMs":2,"presentation":{"kind":"exec","commandText":"echo safe",
            "allowedDecisions":["deny"],"explanation":\(explanation)}}}
            """
            #expect(throws: (any Error).self) {
                try OpenClawApprovalExplanation.decodeResult(ApprovalGetResult.self, from: Data(canonical.utf8))
            }
        }
    }
}
