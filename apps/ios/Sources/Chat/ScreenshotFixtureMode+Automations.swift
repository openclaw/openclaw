import Foundation
import OpenClawProtocol

/// Read-only answers for the automation detail in screenshot mode, matching `infoAutomations`.
extension ScreenshotFixtureMode {
    private static var automationDefinitions: [String: [String: Any]] {
        [
            "sweep": [
                "name": "Screenshot sweep",
                "enabled": true,
                "message": "Capture every release screen and flag visual regressions.",
                "schedule": ["kind": "every", "everyMs": 21_600_000],
                "run": ["status": "error", "summary": "Two screens changed since the last release."],
            ],
            "release": [
                "name": "Release notes",
                "enabled": false,
                "message": "Draft the release notes from the merged pull requests.",
                "schedule": ["kind": "cron", "expr": "0 9 * * FRI#2", "tz": "UTC"],
                "run": ["status": "ok", "summary": "Drafted notes for six merged pull requests."],
            ],
            "brief": [
                "name": "Weekly partner update from meeting notes, closed tasks and open decisions",
                "enabled": true,
                "message": """
                Read my notes, meeting transcripts and closed tasks from the last seven days. \
                Draft a short update for the partners with three sections: wins, risks and asks.

                Keep it under 200 words. Use plain sentences, no bullet lists inside sections, \
                and name the owner of each risk. Put open decisions last and say which ones need \
                an answer this week.

                Do not send anything. Leave the draft in the chat and ask me to review it.
                """,
                "model": "anthropic/claude-opus-5-5",
                "schedule": ["kind": "cron", "expr": "30 8 * * 1", "tz": TimeZone.current.identifier],
                "runs": [
                    ["status": "ok", "durationMs": 72400, "ago": 6, "summary": """
                    Drafted the update: two wins (Lisbon pilot signed, hiring plan approved), one risk on \
                    the Q1 data migration owned by Priya, and three open decisions.
                    """],
                    ["status": "ok", "durationMs": 58100, "ago": 13, "summary": """
                    Drafted the update. The pricing review is still open and needs an answer before the \
                    board call on Thursday.
                    """],
                    ["status": "ok", "durationMs": 64000, "ago": 20, "summary": """
                    Quiet week: one win, no new risks. Asked whether to move the partner offsite to December.
                    """],
                ],
            ],
        ]
    }

    static func automationResponse(_ method: String, _ params: [String: AnyCodable]) throws -> Data {
        let id = params["id"]?.value as? String ?? ""
        let value: [String: Any]
        switch method {
        case "cron.get":
            guard let job = self.automationDefinitions[id] else { throw CocoaError(.fileNoSuchFile) }
            value = [
                "id": id,
                "name": job["name"] ?? "",
                "enabled": job["enabled"] ?? true,
                "sessionTarget": "isolated",
                "agentId": "main",
                "payload": ["kind": "agentTurn", "message": job["message"] ?? ""]
                    .merging(job["model"].map { ["model": $0] } ?? [:]) { $1 },
                "schedule": job["schedule"] ?? [:],
                "configRevision": "screenshot-fixture",
                "state": Self.automationState(job),
            ]
        case "cron.runs":
            value = ["entries": self.automationRuns(id)]
        case "cron.list":
            // The same jobs Chat Info shows; without `--openclaw-info-populated` the list is empty.
            let populated = ProcessInfo.processInfo.arguments.contains("--openclaw-info-populated")
            let jobs = (populated ? ["sweep", "release", "brief"] : []).compactMap { id -> [String: Any]? in
                guard let job = self.automationDefinitions[id] else { return nil }
                return [
                    "id": id,
                    "name": job["name"] ?? "",
                    "enabled": job["enabled"] ?? true,
                    "schedule": job["schedule"] ?? [:],
                    "lastRunStatus": Self.automationState(job)["lastRunStatus"] ?? "ok",
                ]
            }
            value = ["jobs": jobs + Self.longListJobs, "hasMore": false, "snapshotRevision": "screenshot-fixture"]
        case "tools.effective":
            // Covers every starter example: calendar, email and web.
            value = ["agentId": "main", "profile": "full", "groups": [[
                "id": "core", "label": "Tools", "source": "core", "tools": [
                    ["id": "web_fetch", "label": "Web fetch", "source": "core"],
                    ["id": "calendar_events", "label": "Calendar", "source": "mcp", "mcpServer": "calendar"],
                    ["id": "gmail_search", "label": "Gmail", "source": "mcp", "mcpServer": "gmail"],
                ],
            ]]]
        case "models.list":
            value = ["models": [
                ["id": "claude-opus-5-5", "name": "Claude Opus 5.5", "provider": "anthropic", "available": true],
                ["id": "gpt-6.2-astra", "name": "GPT-6.2 Astra", "provider": "openai", "available": true],
            ]]
        default:
            throw CocoaError(.featureUnsupported)
        }
        return try JSONSerialization.data(withJSONObject: value)
    }

    /// Enough extra rows for the Automations list to scroll under its header.
    private static var longListJobs: [[String: Any]] {
        guard ProcessInfo.processInfo.arguments.contains("--openclaw-automations-long-list") else { return [] }
        let names = [
            "Morning inbox summary", "Calendar conflicts check", "Dependency update review",
            "Weekly metrics digest", "Backup verification", "Support queue triage",
            "Invoice reminders", "Release branch health", "Team standup notes",
            "Customer feedback roundup", "Security advisories scan", "Monthly expense report",
        ]
        return names.enumerated().map { index, name in
            [
                "id": "long-\(index)",
                "name": name,
                "enabled": true,
                "schedule": ["kind": "every", "everyMs": (index + 1) * 1_800_000],
                "lastRunStatus": index == 2 ? "error" : "ok",
            ]
        }
    }

    /// The most recent scheduled run, counted back in days from now, at the job's own clock time.
    private static func automationRuns(_ id: String) -> [[String: Any]] {
        guard let job = self.automationDefinitions[id] else { return [] }
        let runs = job["runs"] as? [[String: Any]] ?? (job["run"] as? [String: Any]).map { [$0] } ?? []
        return runs.enumerated().map { index, run in
            var entry = run
            let days = run["ago"] as? Int ?? index + 1
            entry["ago"] = nil
            let date = Calendar.current.date(byAdding: .day, value: -days, to: Self.fixtureClock(job)) ?? .now
            entry["ts"] = Int64(date.timeIntervalSince1970 * 1000)
            return entry
        }
    }

    private static func automationState(_ job: [String: Any]) -> [String: Any] {
        var state: [String: Any] = [:]
        let latest = (job["runs"] as? [[String: Any]])?.first ?? job["run"] as? [String: Any]
        if let status = latest?["status"] {
            state["lastRunStatus"] = status
        }
        if job["enabled"] as? Bool != false {
            let next = Calendar.current.date(byAdding: .day, value: 1, to: Self.fixtureClock(job)) ?? .now
            state["nextRunAtMs"] = Int64(next.timeIntervalSince1970 * 1000)
        }
        return state
    }

    /// Today at the time the cron schedule names, or 9:00 AM.
    private static func fixtureClock(_ job: [String: Any]) -> Date {
        let fields = ((job["schedule"] as? [String: Any])?["expr"] as? String)?.split(separator: " ") ?? []
        let minute = fields.count == 5 ? Int(fields[0]) ?? 0 : 0
        let hour = fields.count == 5 ? Int(fields[1]) ?? 9 : 9
        return Calendar.current.date(bySettingHour: hour, minute: minute, second: 0, of: .now) ?? .now
    }
}
