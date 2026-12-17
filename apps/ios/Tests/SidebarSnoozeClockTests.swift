import Foundation
import Observation
import OpenClawChatUI
import OpenClawProtocol
import Synchronization
import XCTest
@testable import OpenClaw

@MainActor
final class SidebarSnoozeClockTests: XCTestCase {
    func testMaterialRowUpdatesKeepUnchangedSnoozeDeadline() async throws {
        let app = NodeAppModel()
        let sidebar = RootSidebarModel()
        var row = OpenClawChatSessionEntry(
            key: "agent:main:b",
            kind: "direct",
            agentId: "main",
            sessionId: "b",
            label: "B")
        var sleeper = OpenClawChatSessionEntry(
            key: "agent:main:later",
            kind: "direct",
            agentId: "main",
            sessionId: "later",
            snoozedUntil: Date.now.addingTimeInterval(3600).timeIntervalSince1970 * 1000)
        sidebar.applyRoster(.init(sessions: [row, sleeper], isCached: false))
        sidebar.setSnoozeWakeUpdatesActive(true)
        defer { sidebar.setSnoozeWakeUpdatesActive(false) }
        var clockChanges = 0
        for i in 1...10 {
            let changed = Mutex(false)
            withObservationTracking { _ = sidebar.now } onChange: { changed.withLock { $0 = true } }
            row.label = "Row \(i)"
            let body = try JSONSerialization.jsonObject(with: JSONEncoder().encode(row))
            let patch: [String: Any] = ["sessionKey": row.key, "reason": "patch", "session": body]
            let event = EventFrame(type: "event", event: "sessions.changed", payload: AnyCodable(patch))
            _ = await sidebar.handleSessionEvent(event, appModel: app)
            XCTAssertEqual(sidebar.sessions.first(where: { $0.key == row.key })?.label, row.label)
            if changed.withLock({ $0 }) { clockChanges += 1 }
        }
        XCTAssertEqual(clockChanges, 0, "A visible rename does not change another row’s snooze deadline.")

        sleeper.snoozedUntil = Date.now.addingTimeInterval(0.2).timeIntervalSince1970 * 1000
        sidebar.applyRoster(.init(sessions: [row, sleeper], isCached: false))
        func visibleKeys() -> [String] {
            RootSidebarModel.sections(
                sessions: sidebar.sessions,
                query: "",
                currentSessionKey: row.key,
                mainSessionKey: "main",
                activeAgentID: "main",
                groups: [],
                now: sidebar.now)
                .flatMap(\.nodes).map(\.session.key)
        }
        XCTAssertFalse(visibleKeys().contains(sleeper.key))
        let wakes = expectation(description: "The sleeping row becomes visible at its deadline")
        withObservationTracking { _ = sidebar.now } onChange: { wakes.fulfill() }
        await fulfillment(of: [wakes], timeout: 3)
        XCTAssertTrue(visibleKeys().contains(sleeper.key))
    }
}
