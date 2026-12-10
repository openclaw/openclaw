#if DEBUG
import Foundation

/// Synthetic RPC responses for the screenshot-mode UI test. Never used by a connected installation.
enum NativeUsagePreview {
    static var isEnabled: Bool {
        let arguments = ProcessInfo.processInfo.arguments
        return arguments.contains("--openclaw-screenshot-mode") && arguments.contains("--openclaw-usage-fixture")
    }

    /// `--openclaw-usage-plans one`, `many` and `notes` exercise the Plan limits tab across its range.
    static var plans: String {
        let arguments = ProcessInfo.processInfo.arguments
        let variant = arguments.drop(while: { $0 != "--openclaw-usage-plans" }).dropFirst().first
        let now = Date.now.timeIntervalSince1970 * 1000
        func window(_ label: String, used: Double, resetsInHours hours: Double? = nil) -> [String: Any] {
            var window: [String: Any] = ["label": label, "usedPercent": used]
            if let hours { window["resetAt"] = now + hours * 3_600_000 }
            return window
        }
        // Shapes follow what each provider's usage plugin sends: Claude has no plan name and its model
        // window has no reset; OpenAI's plan arrives as the raw plan type; OpenRouter reports billing only.
        let claude: [String: Any] = [
            "provider": "anthropic", "displayName": "Claude",
            "windows": [window("5h", used: 24, resetsInHours: 2.24), window("Week", used: 84, resetsInHours: 47.3)] +
                (variant == "many" ? [window("Opus", used: 41)] : []),
        ]
        var openAI: [String: Any] = [
            "provider": "openai", "displayName": "OpenAI", "plan": "pro",
            "windows": [window("5h", used: 9, resetsInHours: 4.03), window("Week", used: 36, resetsInHours: 100.3)],
        ]
        var openRouter: [String: Any] = [
            "provider": "openrouter", "displayName": "OpenRouter", "windows": [[String: Any]](),
            "billing": [
                ["type": "balance", "label": "Account balance", "amount": 18.4, "unit": "USD"],
                ["type": "spend", "label": "Account usage", "amount": 41.6, "unit": "USD"],
            ],
        ]
        let providers: [[String: Any]]
        switch variant {
        case "one":
            providers = [[
                "provider": "anthropic", "displayName": "Claude",
                "windows": [window("5h", used: 24, resetsInHours: 2.24), window("Week", used: 42, resetsInHours: 95.3)],
            ]]
        case "many":
            openAI["billing"] = [["type": "balance", "amount": 120, "unit": "credits"]]
            providers = [
                claude, openAI,
                [
                    "provider": "github-copilot", "displayName": "Copilot", "plan": "individual",
                    "windows": [window("Premium", used: 62), window("Chat", used: 0)],
                ],
                [
                    "provider": "xai", "displayName": "SuperGrok",
                    "windows": [window("Weekly", used: 1, resetsInHours: 42.45)],
                ],
                openRouter,
            ]
        case "notes":
            // A provider's own summary, a failed provider, and a used-up window.
            openRouter["summary"] = "$1.20 today · $6.80 this week"
            providers = [
                [
                    "provider": "anthropic",
                    "displayName": "Claude",
                    "windows": [window("5h", used: 100, resetsInHours: 1.4)],
                ],
                openRouter,
                [
                    "provider": "openai", "displayName": "OpenAI", "windows": [[String: Any]](),
                    "error": "Sign in again to see OpenAI limits.",
                ],
            ]
        default: providers = [claude, openAI, openRouter]
        }
        let data = try? JSONSerialization.data(withJSONObject: ["providers": providers])
        return data.flatMap { String(data: $0, encoding: .utf8) } ?? #"{"providers":[]}"#
    }

    /// The catalog names the Models list shows. The last fixture model is deliberately not in the catalog.
    static let models = #"""
    {"models":[{"id":"claude-opus-5-5","name":"Claude Opus 5.5","provider":"anthropic"},
               {"id":"gpt-5.6-luna","name":"GPT-5.6 Luna","provider":"openai"},
               {"id":"claude-opus-4-6","name":"Claude Opus 4.6","provider":"anthropic"}]}
    """#

    static func report(_ query: NativeUsageQuery) throws -> Data {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.timeZone = TimeZone(identifier: query.timeZone)
        formatter.dateFormat = "yyyy-MM-dd"
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = formatter.timeZone
        guard let first = formatter.date(from: query.startDate), let last = formatter.date(from: query.endDate) else {
            throw CocoaError(.coderInvalidValue)
        }
        // `priced: false` is usage from a model the Gateway has no rates for.
        func totals(_ n: Int, priced: Bool = true, missing: Int = 0) -> [String: Any] {
            let cost = priced ? Double(n) / 50000 : 0
            return [
                "input": n * 4,
                "output": n * 2,
                "cacheRead": n * 3,
                "cacheWrite": n,
                "totalTokens": n * 10,
                "totalCost": cost,
                "inputCost": cost * 0.45,
                "outputCost": cost * 0.45,
                "cacheReadCost": cost * 0.05,
                "cacheWriteCost": cost * 0.05,
                "missingCostEntries": missing,
            ]
        }
        let share = query.agentId == nil ? 3 : query.agentId == "Research" ? 2 : 1
        let today = calendar.startOfDay(for: .now)
        var daily = [[String: Any]]()
        var modelDaily = [[String: Any]]()
        var total = 0
        var date = first
        while date <= last, daily.count < 366 {
            let day = calendar.ordinality(of: .day, in: .year, for: date) ?? 1
            let weekend = calendar.isDateInWeekend(date) ? 2 : 3
            // Today is still in progress, so its bar is short.
            let count = (80 + (day * 71) % 320) * share * weekend / 3 / (date == today ? 3 : 1)
            let key = formatter.string(from: date)
            var entry = totals(count)
            entry["date"] = key
            daily.append(entry)
            let anthropic = count * (55 + (day * 13) % 21) / 100
            let openRouter = count * 3 / 100
            let split: [(String, Int, Double)] = [
                ("anthropic", anthropic, 0.84), ("openai", count - anthropic - openRouter, 0.16),
                ("openrouter", openRouter, 0),
            ]
            for (provider, tokens, costShare) in split where tokens > 0 {
                modelDaily.append([
                    "date": key, "provider": provider, "tokens": tokens * 10,
                    "cost": Double(count) / 50000 * costShare, "count": 1,
                ])
            }
            total += count
            guard let next = calendar.date(byAdding: .day, value: 1, to: date) else { break }
            date = next
        }
        let unpriced = total * 3 / 100
        var stats = totals(total - unpriced)
        stats.merge(totals(unpriced, priced: false, missing: 4)) { priced, missing in
            if let lhs = priced as? Int, let rhs = missing as? Int { return lhs + rhs }
            return (priced as? Double ?? 0) + (missing as? Double ?? 0)
        }
        let research = total * 56 / 100
        let writing = total * 29 / 100
        let agents: [[String: Any]] = if let id = query.agentId {
            [["agentId": id, "totals": stats]]
        } else {
            [
                ["agentId": "Research", "totals": totals(research)],
                ["agentId": "Writing", "totals": totals(writing)],
                ["agentId": "Main", "totals": totals(total - research - writing)],
            ]
        }
        let opus = total * 52 / 100
        let luna = total * 30 / 100
        let sessions = (share == 3 ? 41 : share == 2 ? 23 : 12) * max(1, daily.count) / 30
        let user = max(1, sessions) * 26 / 5
        let calls = max(1, sessions) * 12
        let tools = ["read", "exec", "edit", "web_search", "web_fetch", "write", "browser", "image", "message"]
        let aggregates: [String: Any] = [
            "sessionCount": max(1, sessions), "messages": [
                "user": user,
                "assistant": user * 9 / 5,
                "toolCalls": calls,
                "errors": 0,
            ],
            "tools": [
                "tools": tools.enumerated().map { ["name": $0.element, "count": calls / (2 + $0.offset)] },
                "uniqueTools": tools.count,
            ],
            "costDaily": daily, "modelDaily": modelDaily,
            "byProvider": [["provider": "anthropic", "totals": stats]], "byChannel": [[
                "channel": "Chat",
                "totals": stats,
            ]],
            "byModel": [
                ["provider": "anthropic", "model": "claude-opus-5-5", "totals": totals(opus)],
                ["provider": "openai", "model": "gpt-5.6-luna", "totals": totals(luna)],
                ["provider": "anthropic", "model": "claude-opus-4-6", "totals": totals(total - opus - luna - unpriced)],
                [
                    "provider": "openrouter", "model": "atlas-preview",
                    "totals": totals(unpriced, priced: false, missing: 4),
                ],
            ],
            "byAgent": agents,
        ]
        return try JSONSerialization.data(withJSONObject: [
            "startDate": query.startDate, "endDate": query.endDate, "totals": stats, "aggregates": aggregates,
            "sessions": [["key": "project", "label": "Project notes", "usage": totals(research)]],
        ])
    }
}
#endif
