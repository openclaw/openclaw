import Foundation
import Testing
@testable import OpenClawChatUI

@MainActor
struct ChatPermissionNextReplyTests {
    @Test(arguments: [
        ("codex", true, true),
        ("claude-cli", true, true),
        ("codex", false, false),
        ("openclaw", true, false),
    ])
    func `a mode waits for the next reply only while another runtime is replying`(
        runtime: String,
        hasActiveRun: Bool,
        waits: Bool) throws
    {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: ToolResultIngestionTransport())
        model.sessions = try [JSONDecoder().decode(
            OpenClawChatSessionEntry.self,
            from: Data(#"{"key":"main","hasActiveRun":\#(hasActiveRun),"agentRuntime":{"id":"\#(runtime)"}}"#.utf8))]

        #expect(model.composerPermissionAppliesNextReply == waits)
    }
}
