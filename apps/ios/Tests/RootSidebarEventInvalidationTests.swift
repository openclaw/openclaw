import Observation
import OpenClawChatUI
import OpenClawProtocol
import Synchronization
import XCTest
@testable import OpenClaw

@MainActor
final class RootSidebarEventInvalidationTests: XCTestCase {
    func testOnlyChangedRowsInvalidateTheSidebar() async throws {
        let appModel = NodeAppModel()
        let model = RootSidebarModel()
        var row = OpenClawChatSessionEntry(key: "agent:main:work", kind: "direct", sessionId: "work", label: "First")
        model.applyRoster(.init(sessions: [row], isCached: false))

        func invalidations(_ frames: [EventFrame]) async -> Int {
            var count = 0
            for frame in frames {
                let changed = Mutex(false)
                withObservationTracking { _ = model.sessions } onChange: { changed.withLock { $0 = true } }
                _ = await model.handleSessionEvent(frame, appModel: appModel)
                if changed.withLock({ $0 }) { count += 1 }
            }
            return count
        }
        func patch(_ row: OpenClawChatSessionEntry) throws -> EventFrame {
            let body = try JSONSerialization.jsonObject(with: JSONEncoder().encode(row))
            let payload: [String: Any] = ["sessionKey": row.key, "reason": "patch", "session": body]
            return EventFrame(type: "event", event: "sessions.changed", payload: AnyCodable(payload))
        }

        let digest = SessionObserverDigest(
            sessionkey: "absent", runid: "old", revision: 1, updatedat: 1, headline: "Old", health: .onTrack)
        let payload = try JSONSerialization.jsonObject(with: JSONEncoder().encode(digest))
        let missing = EventFrame(type: "event", event: "session.observer", payload: AnyCodable(payload))
        let absent = await invalidations(Array(repeating: missing, count: 10))
        let repeated = try await invalidations(Array(repeating: patch(row), count: 10))
        row.label = "Renamed"
        let renamed = try await invalidations([patch(row)])
        XCTAssertEqual(absent, 0)
        XCTAssertEqual(repeated, 0)
        XCTAssertEqual(renamed, 1)
        XCTAssertEqual(model.sessions.first?.label, "Renamed")
    }
}
