import OpenClawChatUI
import OpenClawProtocol
import XCTest
@testable import OpenClaw

@MainActor
final class RootSidebarEventInvalidationTests: XCTestCase {
    func testIgnoredDigestAndRepeatedRowKeepSidebarClock() async throws {
        let appModel = NodeAppModel()
        let model = RootSidebarModel()
        var row = OpenClawChatSessionEntry(key: "agent:main:work", kind: "direct", sessionId: "work", label: "First")
        model.applyRoster(.init(sessions: [row], isCached: false))
        let before = model.now
        let digest = SessionObserverDigest(
            sessionkey: "absent", runid: "old", revision: 1, updatedat: 1, headline: "Old", health: .onTrack)
        let payload = try JSONSerialization.jsonObject(with: JSONEncoder().encode(digest))
        _ = await model.handleSessionEvent(EventFrame(
            type: "event", event: "session.observer", payload: AnyCodable(payload)), appModel: appModel)
        XCTAssertEqual(model.now, before)

        func apply(_ row: OpenClawChatSessionEntry) async throws {
            let body = try JSONSerialization.jsonObject(with: JSONEncoder().encode(row))
            let payload: [String: Any] = ["sessionKey": row.key, "reason": "patch", "session": body]
            _ = await model.handleSessionEvent(EventFrame(
                type: "event", event: "sessions.changed", payload: AnyCodable(payload)), appModel: appModel)
        }
        try await apply(row)
        XCTAssertEqual(model.now, before)
        row.label = "Renamed"
        try await apply(row)
        XCTAssertEqual(model.sessions.first?.label, "Renamed")
    }
}
