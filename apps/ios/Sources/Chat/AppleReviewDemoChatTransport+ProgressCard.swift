import Foundation
import OpenClawChatUI
import OpenClawProtocol

extension LocalFixtureChatTransport {
    func gatewayAdvertisesMethod(_ method: String) async -> Bool? {
        guard ScreenshotFixtureMode.progressCardEnabled || ActivityPillsFixture.isEnabled,
              ["progressCard.get", "progressCard.refresh"].contains(method)
        else { return nil }
        return true
    }

    /// The activity fixture's agent takes its time with a refresh, so the plan's working state stays on screen.
    func refreshProgressCard(
        sessionKey _: String,
        agentID _: String?,
        idempotencyKey _: String) async throws -> OpenClawChatProgressCardRefreshResult
    {
        guard ActivityPillsFixture.isEnabled else { throw CancellationError() }
        try await Task.sleep(for: .seconds(60))
        throw CancellationError()
    }

    func fetchProgressCard(sessionKey: String, agentID _: String?) async throws -> ProgressCard? {
        if let card = ActivityPillsFixture.progressCard(sessionKey: sessionKey) { return card }
        guard ScreenshotFixtureMode.progressCardEnabled || ScreenshotFixtureMode.progressBarEnabled else { return nil }
        return ProgressCard(
            sessionkey: sessionKey,
            revision: 1,
            updatedat: 0,
            markdown: ScreenshotFixtureMode.progressCardEnabled ? nil : """
            <progress aria-label="Sample tasks · 3/5" value="3" max="5"></progress>

            Now: reading the sample diff.
            """,
            steps: ScreenshotFixtureMode.progressCardEnabled ? [
                ProgressCardStep(step: "Collect the sample data", status: .completed),
                ProgressCardStep(step: "Draft the summary", status: .inProgress),
                ProgressCardStep(step: "Share the result", status: .pending),
            ] : [])
    }
}
