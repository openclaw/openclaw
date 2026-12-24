import Foundation
import XCTest
@testable import OpenClawChatUI

final class ChatWorkspaceConflictTests: XCTestCase {
    func testConflictDetailsSurviveHistoryAndCacheWithoutParsingTheSummary() throws {
        let json = """
        {"role":"custom","customType":"cloud-workspace-conflict","content":"Cloud result applied.",
         "details":{"paths":["docs/index.md","src/calendar.ts"],"totalCount":8,
                    "stagedResultRef":"refs/openclaw/worker-results/calendar"}}
        """
        let message = try JSONDecoder().decode(OpenClawChatMessage.self, from: Data(json.utf8))
        let cached = try JSONDecoder().decode(OpenClawChatMessage.self, from: JSONEncoder().encode(message))
        for row in [message, cached] {
            let conflict = try XCTUnwrap(ChatWorkspaceConflict(row))
            XCTAssertEqual(conflict.paths, ["docs/index.md", "src/calendar.ts"])
            XCTAssertEqual(conflict.totalCount, 8)
            XCTAssertEqual(conflict.pathSummary, "2 of 8 paths reported")
            XCTAssertEqual(conflict.stagedResultRef, "refs/openclaw/worker-results/calendar")
        }

        let ordinary = json.replacingOccurrences(of: "cloud-workspace-conflict", with: "cloud-workspace-history-note")
        XCTAssertNil(try ChatWorkspaceConflict(JSONDecoder().decode(
            OpenClawChatMessage.self,
            from: Data(ordinary.utf8))))
    }
}
