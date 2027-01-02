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

    func testUnrelatedSessionUpdateDoesNotInvalidateAddressedChatName() async {
        let model = OpenClawChatViewModel(
            sessionKey: "agent:main:a",
            transport: LocalFixtureChatTransport(fixture: .appScreenshots))
        defer { model.detachTransport() }
        let a = OpenClawChatSessionEntry(
            key: "agent:main:a",
            kind: "direct",
            agentId: "main",
            sessionId: "a",
            label: "Open")
        let b = OpenClawChatSessionEntry(
            key: "agent:main:b",
            kind: "direct",
            agentId: "main",
            sessionId: "b",
            label: "Target")
        var c = OpenClawChatSessionEntry(
            key: "agent:main:c",
            kind: "direct",
            agentId: "main",
            sessionId: "c",
            label: "Other")
        for useSidebarData in [false, true] {
            if useSidebarData {
                let sidebar = OpenClawChatSessionSidebarData()
                sidebar.receive([a, b, c], read: sidebar.beginRead(), replacingAgent: "main")
                model.sidebarData = sidebar
            } else {
                model.sidebarData = nil
                model.sessions = [a, b, c]
            }

            var invalidations = 0
            for idx in 1...5 {
                let changed = Mutex(false)
                _ = withObservationTracking { model.addressedChatName(for: b.key) } onChange: {
                    changed.withLock { $0 = true }
                }
                c.updatedAt = Double(idx * 100)
                await model.handleTransportEvent(.sessionsChanged(.init(
                    sessionKey: c.key, agentId: "main", reason: "patch", session: c)))?.value
                if changed.withLock({ $0 }) { invalidations += 1 }
            }
            XCTAssertEqual(invalidations, 0)
        }
    }

    func testSidebarRosterMembershipChangeUpdatesAddressedChatName() {
        let model = OpenClawChatViewModel(
            sessionKey: "agent:main:a",
            transport: LocalFixtureChatTransport(fixture: .appScreenshots))
        defer { model.detachTransport() }
        let sidebar = OpenClawChatSessionSidebarData()
        let a = OpenClawChatSessionEntry(
            key: "agent:main:a",
            kind: "direct",
            agentId: "main",
            sessionId: "a",
            label: "Open")
        let b = OpenClawChatSessionEntry(
            key: "agent:main:b",
            kind: "direct",
            agentId: "main",
            sessionId: "b",
            label: "Design")
        // Seed entry b in entries without placing it in main's roster.
        sidebar.receive([b], read: sidebar.beginRead(), replacingAgent: nil)
        sidebar.receive([a], read: sidebar.beginRead(), replacingAgent: "main")
        model.sidebarData = sidebar

        let entered = Mutex(false)
        let before = withObservationTracking { model.addressedChatName(for: b.key) } onChange: {
            entered.withLock { $0 = true }
        }
        XCTAssertNil(before)
        sidebar.receive([a, b], read: sidebar.beginRead(), replacingAgent: "main")
        XCTAssertTrue(entered.withLock { $0 })
        XCTAssertEqual(model.addressedChatName(for: b.key), "Design")

        let left = Mutex(false)
        let whileInRoster = withObservationTracking { model.addressedChatName(for: b.key) } onChange: {
            left.withLock { $0 = true }
        }
        XCTAssertEqual(whileInRoster, "Design")
        sidebar.receive([a], read: sidebar.beginRead(), replacingAgent: "main")
        XCTAssertTrue(left.withLock { $0 })
        XCTAssertNil(model.addressedChatName(for: b.key))
    }
}
