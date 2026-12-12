import Foundation
import Testing
@testable import OpenClawChatUI

struct ChatPRReaderTests {
    private struct Transport: ChatPRReaderTransport {
        let requested = AsyncTestGate()
        let release = AsyncTestGate()

        func pullRequestOverview(url: String, sessionKey _: String, refresh _: Bool) async throws -> Data? {
            Data(#"{"url":"\#(url)","title":"Update notes","badge":{"label":"Open"}}"#.utf8)
        }

        func pullRequestChecks(url: String, sessionKey _: String) async throws -> Data? {
            self.requested.open()
            await self.release.wait()
            return Data(#"{"url":"\#(url)","checks":{"items":[{"name":"build","state":"success"}]}}"#.utf8)
        }
    }

    @Test(.testWaitLimit) @MainActor
    func `unlinked pull request is readable while checks load`() async throws {
        let reader = ChatPRReader()
        let request = try #require(ChatActivityPullRequest.unlinked(id: "example/notes#42"))
        let transport = Transport()
        let task = try #require(reader.load(request, sessionKey: "main", transport: transport))
        await transport.requested.wait()
        #expect(reader.entries[request.url]?.pullRequest?.title == "Update notes")
        transport.release.open()
        await task.value
        #expect(reader.entries[request.url]?.pullRequest?.details?.checks?.passed == 1)
    }
}
