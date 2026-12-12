import Foundation
import OpenClawChatUI

/// `--openclaw-session-families-fixture`: parents with their children for the sidebar and the Sessions page. A
/// grouped parent has a child without a group and a child with its own group, and a second parent has more
/// children than a parent lists at first. Local rows only; no Gateway requests.
extension ScreenshotFixtureMode {
    static var sessionFamiliesEnabled: Bool {
        ProcessInfo.processInfo.arguments.contains("--openclaw-session-families-fixture")
    }

    /// One clock for the fixture, so repeated reads return equal rows.
    static let sessionFamiliesStart = Date()

    static func sessionFamilyRows(now: Date = Self.sessionFamiliesStart) -> [OpenClawChatSessionEntry] {
        let nowMs = now.timeIntervalSince1970 * 1000
        func fixtureSession(
            _ key: String,
            _ label: String,
            minutesAgo: Double,
            parent: String? = nil,
            category: String? = nil) -> OpenClawChatSessionEntry
        {
            var entry = OpenClawChatSessionEntry(key: "agent:main:\(key)")
            entry.label = label
            entry.agentId = "main"
            entry.updatedAt = nowMs - minutesAgo * 60000
            entry.parentSessionKey = parent.map { "agent:main:\($0)" }
            entry.category = category
            return entry
        }
        let unreadFailures = ProcessInfo.processInfo.arguments.contains("--openclaw-family-unread-failures")
        let launchTasks = [
            "Draft the announcement", "Record the demo", "Update the changelog", "Refresh the screenshots",
            "Check the docs links", "Write the release notes", "Prepare the newsletter", "Schedule the posts",
            "Test the installer", "Review the pricing page", "Plan the livestream", "Collect beta feedback",
        ]
        return [
            fixtureSession("family-website", "Website refresh", minutesAgo: 2, category: "Research"),
            fixtureSession("family-audit", "Landing page audit", minutesAgo: 1, parent: "family-website"),
            fixtureSession("family-copy", "Copy review", minutesAgo: 3, parent: "family-website", category: "Delivery"),
            fixtureSession("family-launch", "Launch week", minutesAgo: 4),
        ] + launchTasks.prefix(unreadFailures ? 11 : launchTasks.count).enumerated().map { index, label in
            let number = index + 1
            var child = fixtureSession(
                "family-launch-\(number)", label, minutesAgo: 5 + Double(index), parent: "family-launch")
            if unreadFailures, (6...10).contains(number) {
                child.unread = true
                child.status = "failed"
            }
            return child
        } + [
            fixtureSession("family-roadmap", "Plan the Q1 roadmap", minutesAgo: 40),
        ]
    }
}
