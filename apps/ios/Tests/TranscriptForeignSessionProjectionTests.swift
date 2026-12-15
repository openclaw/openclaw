import Foundation
import Observation
import OpenClawKit
import Synchronization
import XCTest
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
final class TranscriptForeignSessionProjectionTests: XCTestCase {
    func testForeignRowPatchDoesNotInvalidateTheOpenHistory() async {
        let model = OpenClawChatViewModel(
            sessionKey: "agent:main:a",
            transport: LocalFixtureChatTransport(fixture: .appScreenshots))
        defer { model.detachTransport() }
        let a = OpenClawChatSessionEntry(
            key: "agent:main:a",
            kind: "direct",
            agentId: "main",
            sessionId: "a",
            label: "Reader")
        var b = OpenClawChatSessionEntry(
            key: "agent:main:b",
            kind: "direct",
            agentId: "main",
            sessionId: "b",
            label: "Other")
        model.sessions = [a, b]
        model.replaceMessages([OpenClawChatMessage(
            role: "assistant",
            content: [.init(type: "text", text: "Reader A")],
            timestamp: nil)])
        let history = ChatTranscriptPresentation.History()
        func readHistory() -> ChatTranscriptPresentation {
            history.project(.init(
                model.transcriptMessages,
                model: model,
                displayOptions: .assistantTrace,
                searchActive: false,
                collapsesWork: true,
                streamingTextRunID: nil))
        }
        var foreignCalls = 0
        for index in 1...10 {
            let changed = Mutex(false)
            _ = withObservationTracking { readHistory() } onChange: { changed.withLock { $0 = true } }
            b.updatedAt = Double(index)
            let task = model.handleTransportEvent(.sessionsChanged(.init(
                sessionKey: b.key,
                agentId: "main",
                reason: "patch",
                session: b)))
            await task?.value
            XCTAssertEqual(model.sessions.first(where: { $0.key == b.key })?.updatedAt, b.updatedAt)
            if changed.withLock({ $0 }) {
                _ = readHistory()
                foreignCalls += 1
            }
        }
        let nameChanged = Mutex(false)
        let foreignHistory = Mutex(false)
        _ = withObservationTracking { readHistory() } onChange: { foreignHistory.withLock { $0 = true } }
        let originalName = withObservationTracking { model.addressedChatName(for: b.key) } onChange: {
            nameChanged.withLock { $0 = true }
        }
        XCTAssertEqual(originalName, "Other")
        b.label = "Renamed"
        await model.handleTransportEvent(.sessionsChanged(.init(sessionKey: b.key, reason: "patch", session: b)))?.value
        XCTAssertTrue(nameChanged.withLock { $0 })
        XCTAssertEqual(model.addressedChatName(for: b.key), "Renamed")
        XCTAssertFalse(foreignHistory.withLock { $0 })
        let ownChange = Mutex(false)
        _ = withObservationTracking { readHistory() } onChange: { ownChange.withLock { $0 = true } }
        model.replaceMessages([OpenClawChatMessage(
            role: "assistant",
            content: [.init(type: "text", text: "Reader A updated")],
            timestamp: nil)])
        XCTAssertTrue(ownChange.withLock { $0 })
        XCTAssertEqual(readHistory().inspectionRows.last?.workMessage?.rawText, "Reader A updated")
        XCTAssertEqual(
            foreignCalls,
            0,
            "Updating a different row must not invalidate this reader's history projection.")
    }
}
