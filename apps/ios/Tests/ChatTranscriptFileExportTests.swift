import Foundation
import OpenClawKit
import Testing
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
struct ChatTranscriptFileExportTests {
    @Test func `writes the selected session title and transcript to the share file`() async throws {
        let model = OpenClawChatViewModel(
            sessionKey: "main",
            transport: IOSGatewayChatTransport(gateway: GatewayNodeSession()))
        defer { model.detachTransport() }
        model.messages = [.init(role: "user", content: [.init(type: "text", text: "Keep this line.")], timestamp: 0)]
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(
            UUID().uuidString,
            isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }

        let canonical = OpenClawChatSessionEntry(key: "agent:main:main", displayName: "A")
        let exact = OpenClawChatSessionEntry(key: "main", displayName: "Review / Friday")
        let unrelated = OpenClawChatSessionEntry(key: "agent:other:other", displayName: "Unrelated")
        let body = "\n\n### User — 1970-01-01T00:00:00Z\n\nKeep this line.\n"
        for (rows, filename, heading) in [
            ([canonical], "A.md", "# A"),
            ([canonical, exact], "Review-Friday.md", "# Review / Friday"),
            ([unrelated], "main.md", "# main"),
        ] {
            model.retainedActiveSession = nil
            model.sessions = rows
            let url = try await ChatInfoPage.writeTranscript(for: model, in: directory)
            #expect(url.lastPathComponent == filename)
            #expect(try Data(contentsOf: url) == Data((heading + body).utf8))
        }
    }

    @Test func `names the file after a chat the roster leaves out`() async throws {
        let key = "agent:main:field-notes"
        let model = OpenClawChatViewModel(
            sessionKey: key,
            transport: IOSGatewayChatTransport(gateway: GatewayNodeSession()))
        defer { model.detachTransport() }
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(
            UUID().uuidString,
            isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        // The capped roster holds newer chats only; the chat's own history row is kept on the side.
        model.sessions = [OpenClawChatSessionEntry(key: "agent:main:newer", displayName: "Newer chat")]
        model.retainedActiveSession = OpenClawChatSessionEntry(key: key, displayName: "Field recording plan")

        let url = try await ChatInfoPage.writeTranscript(for: model, in: directory)
        #expect(url.lastPathComponent == "Field recording plan.md")
        #expect(try String(contentsOf: url, encoding: .utf8).hasPrefix("# Field recording plan"))
    }

    @Test func `keeps previous exports unchanged`() async throws {
        let model = OpenClawChatViewModel(
            sessionKey: "main",
            transport: IOSGatewayChatTransport(gateway: GatewayNodeSession()))
        defer { model.detachTransport() }
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        model.messages = [.init(role: "user", content: [.init(type: "text", text: "First version.")], timestamp: 0)]
        let first = try await ChatInfoPage.writeTranscript(for: model, in: directory)
        model.messages = [.init(role: "user", content: [.init(type: "text", text: "Second version.")], timestamp: 0)]
        let second = try await ChatInfoPage.writeTranscript(for: model, in: directory)
        #expect(first != second)
        #expect(first.lastPathComponent == second.lastPathComponent)
        #expect(try String(contentsOf: first, encoding: .utf8).contains("First version."))
        #expect(try String(contentsOf: second, encoding: .utf8).contains("Second version."))
    }

    @Test func `does not write a cancelled export`() async throws {
        let model = OpenClawChatViewModel(
            sessionKey: "main",
            transport: IOSGatewayChatTransport(gateway: GatewayNodeSession()))
        defer { model.detachTransport() }
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let task = Task { try await ChatInfoPage.writeTranscript(for: model, in: directory) }
        task.cancel()
        await #expect(throws: CancellationError.self) { try await task.value }
        #expect(!FileManager.default.fileExists(atPath: directory.path))
    }

    @Test func `reports a directory creation failure`() async throws {
        let model = OpenClawChatViewModel(
            sessionKey: "main",
            transport: IOSGatewayChatTransport(gateway: GatewayNodeSession()))
        defer { model.detachTransport() }
        let directory = URL(fileURLWithPath: "/dev/null/OpenClawTranscripts", isDirectory: true)
        await #expect(throws: (any Error).self) {
            try await ChatInfoPage.writeTranscript(for: model, in: directory)
        }
    }
}
