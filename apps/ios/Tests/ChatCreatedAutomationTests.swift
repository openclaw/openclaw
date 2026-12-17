import Foundation
import XCTest
@testable import OpenClawChatUI

final class ChatCreatedAutomationTests: XCTestCase {
    @MainActor func testOnlyPairedSavedSlotsAppearOnceInDeclarationOrder() async throws {
        let slots = [["slotId": "a", "name": "Screenshot sweep"], ["slotId": "b", "name": "Release notes"]]
        let plan: [String: Any] = ["type": "automation_creation_plan", "planId": "p", "slots": slots]
        func saved(_ slot: String, _ id: String) -> [String: Any] {
            ["type": "automation_creation_result", "planId": "p", "slotId": slot, "status": "created", "jobId": id]
        }
        var history: [[String: Any]] = []
        func call(_ id: String, _ args: [String: Any], _ receipt: [String: Any], failed: Bool = false) {
            history += [
                [
                    "role": "assistant",
                    "content": [["type": "toolCall", "id": id, "name": "automations", "arguments": args]],
                ],
                [
                    "role": "toolResult",
                    "toolCallId": id,
                    "toolName": "automations",
                    "isError": failed,
                    "details": ["automationCreation": receipt, "job": "not-for-cache"],
                    "content": [],
                ],
            ]
        }
        call("plan", ["action": "plan"], plan)
        call("failed", ["action": "add", "position": 1], saved("a", "wrong"), failed: true)
        call("mismatch", ["action": "add", "position": 1], saved("b", "wrong"))
        call("update", ["action": "update"], saved("a", "wrong"))
        call("second", ["action": "add", "position": 2], saved("b", "release"))
        call("first", ["action": "add", "planId": "p", "slotId": "a", "job": "not-for-cache"], saved("a", "sweep"))
        call("duplicate", ["action": "add", "position": 1], saved("a", "replacement"))
        for index in history.indices {
            history[index]["__openclaw"] = ["runId": "run", "id": "m-\(index)"]
        }
        let decoded = try JSONDecoder().decode(
            [OpenClawChatMessage].self,
            from: JSONSerialization.data(withJSONObject: history))
        let cards = ChatToolRepeats.present(decoded, searchActive: false).messages.compactMap(\.createdAutomations)
        XCTAssertEqual(cards.map { $0.map(\.id) }, [["sweep", "release"]])
        XCTAssertEqual(cards.first?.map(\.name), ["Screenshot sweep", "Release notes"])

        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        await databases.store(gatewayID: "gateway").storeCanonicalTranscript(
            sessionKey: "main", agentID: nil, messages: decoded, canonicalMessageIdempotencyKeys: [])
        try databases.close()
        let reopened = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? reopened.close() }
        let cached = await reopened.store(gatewayID: "gateway").loadTranscript(sessionKey: "main")
        let offline = ChatToolRepeats.present(cached, searchActive: false).messages.compactMap(\.createdAutomations)
        XCTAssertEqual(offline, cards)
        let json = try JSONEncoder().encode(cached)
        XCTAssertFalse(String(decoding: json, as: UTF8.self).contains("not-for-cache"))
    }

    @MainActor func testOnlyGatewayInstallerBlocksSurviveRoundTripAsReceipts() throws {
        let plan: [String: Any] = [
            "type": "automation_creation_plan",
            "planId": "install",
            "slots": [["slotId": "s", "name": "Sweep"]],
        ]
        let result: [String: Any] = [
            "type": "automation_creation_result",
            "planId": "install",
            "slotId": "s",
            "status": "created",
            "jobId": "sweep",
        ]
        func jobs(provider: String) throws -> [String] {
            let wire = [plan, result].map { [
                "role": "assistant",
                "provider": provider,
                "model": "gateway-injected",
                "content": [$0],
            ] as [String: Any] }
            let messages = try JSONDecoder().decode(
                [OpenClawChatMessage].self,
                from: JSONSerialization.data(withJSONObject: wire))
            let cached = try JSONDecoder().decode([OpenClawChatMessage].self, from: JSONEncoder().encode(messages))
            return ChatCreatedAutomations.project(cached).compactMap(\.createdAutomations).flatMap { $0.map(\.id) }
        }
        XCTAssertEqual(try jobs(provider: "openclaw"), ["sweep"])
        XCTAssertEqual(try jobs(provider: "other"), [])
    }
}
