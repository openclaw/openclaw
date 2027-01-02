import Foundation
import Observation
import OpenClawProtocol
import Synchronization
import XCTest
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
final class ActiveChatSessionPresentationTests: XCTestCase {
    func testOtherSessionDigestsDoNotInvalidateActivePresentation() async throws {
        let app = NodeAppModel()
        app.enterScreenshotFixtureMode()
        let owner = app.chatPresentation
        owner.sync(appModel: app)
        let model = try XCTUnwrap(owner.viewModel)
        defer { model.detachTransport() }
        // Let the fixture bootstrap finish so it cannot replace the roster under test.
        await model.bootstrapTask?.value
        let active = OpenClawChatSessionEntry(key: model.sessionKey, label: "Active")
        let other = OpenClawChatSessionEntry(
            key: "agent:main:other", hasActiveRun: true, activeRunIds: ["other-run"])
        model.sessions = [active, other]
        try await self.waitUntil { owner.activeSessionPresentation?.header?.title == "Active" }

        let rosterInvalidations = Mutex(0)
        let presentationInvalidations = Mutex(0)
        withObservationTracking {
            _ = owner.activeSessionPresentation
        } onChange: {
            presentationInvalidations.withLock { $0 += 1 }
        }
        for revision in 1...4 {
            withObservationTracking {
                _ = model.currentSessionEntry()
                _ = model.currentSessionReasoningVisible
                _ = model.activeSessionEntry()
            } onChange: {
                rosterInvalidations.withLock { $0 += 1 }
            }
            model.handleTransportEvent(.sessionObserver(SessionObserverDigest(
                sessionkey: other.key,
                runid: "other-run",
                revision: revision,
                updatedat: 200,
                headline: "Other session update",
                health: .onTrack)))
            XCTAssertEqual(model.sessions.last?.observerDigest?.revision, revision)
            XCTAssertEqual(model.currentSessionEntry(), active)
            // Allow the projection to process each revision, rather than coalescing the whole burst.
            try await Task.sleep(for: .milliseconds(20))
        }
        let before = rosterInvalidations.withLock { $0 }
        let after = presentationInvalidations.withLock { $0 }
        print("Active chat metadata invalidations for four admitted B revisions: roster=\(before) projection=\(after)")
        XCTAssertEqual(before, 0)
        XCTAssertEqual(after, 0)
        XCTAssertEqual(owner.activeSessionPresentation?.header?.title, "Active")

        var updated = active
        updated.isMain = true
        updated.label = "Renamed"
        updated.reasoningLevel = "on"
        updated.worktree = .init(id: "checkout", branch: nil, repoRoot: "/tmp/project")
        model.sessions[0] = updated
        try await self.waitUntil { owner.activeSessionPresentation?.header?.title == "Renamed" }
        XCTAssertEqual(presentationInvalidations.withLock { $0 }, 1)
        XCTAssertEqual(owner.activeSessionPresentation?.isMain, true)
        XCTAssertEqual(owner.activeSessionPresentation?.reasoningVisible, true)
        XCTAssertEqual(owner.activeSessionPresentation?.header?.project, "project")
        XCTAssertNotNil(owner.activeSessionPresentation?.checkout)
        XCTAssertNil(owner.activeSessionPresentation?.checkout?.branch)
        XCTAssertEqual(owner.activeSessionPresentation?.checkout?.hasActiveRun, false)
        model.sessions[0].hasActiveRun = true
        try await self.waitUntil { owner.activeSessionPresentation?.checkout?.hasActiveRun == true }
        model.sessions[0].hasActiveRun = false
        try await self.waitUntil { owner.activeSessionPresentation?.checkout?.hasActiveRun == false }
    }

    private func waitUntil(_ condition: () -> Bool) async throws {
        let clock = ContinuousClock()
        let deadline = clock.now.advanced(by: .seconds(3))
        while !condition() {
            guard clock.now < deadline else { throw WaitError.timedOut }
            try await Task.sleep(for: .milliseconds(10))
        }
    }

    private enum WaitError: Error { case timedOut }
}
