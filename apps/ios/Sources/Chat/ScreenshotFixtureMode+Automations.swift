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
                "name": "Morning brief",
                "enabled": true,
                "message": "Summarize today’s priorities and upcoming appointments.",
                "schedule": ["kind": "cron", "expr": "0 17 * * MON-FRI", "tz": "UTC"],
                "run": ["status": "ok", "summary": "Three priorities and two meetings today."],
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
                "payload": ["kind": "agentTurn", "message": job["message"] ?? ""],
                "schedule": job["schedule"] ?? [:],
                "configRevision": "screenshot-fixture",
            ]
        case "cron.runs":
            var run = self.automationDefinitions[id]?["run"] as? [String: Any] ?? [:]
            run["ts"] = 1_795_730_000_000
            value = ["entries": [run]]
        default:
            throw CocoaError(.featureUnsupported)
        }
        return try JSONSerialization.data(withJSONObject: value)
    }
}
