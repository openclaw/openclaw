import Foundation
import OpenClawChatUI

/// `--openclaw-shared-chat-fixture`: a chat four people write in, with synthetic names. The viewer
/// is `fixture-you` (Victor). Screenshots and UI tests only.
extension LocalFixtureChatStore {
    static var sharedChatFixture: Bool {
        ProcessInfo.processInfo.arguments.contains("--openclaw-shared-chat-fixture")
    }

    /// Who wrote each person row: profile ID and name.
    private static let sharedChatPeople = [
        "obviyus": ("mock-user-obviyus", "obviyus"),
        "josh": ("mock-user-josh", "josh"),
        "mariana": ("mock-user-mariana", "Mariana Albuquerque Fontes"),
        "you": ("fixture-you", "Victor"),
    ]

    /// (author, text): a person's key, "agent" for a reply, or "tool" for a command and its result.
    private static let sharedChatScript: [(String, String)] = [
        ("you", "Morning. Is the nightly done?"),
        ("agent", "Yes. All 214 checks passed and the TestFlight build is uploading."),
        ("josh", "Can you post the changelog in the release thread?"),
        ("agent", "Posted. It lists the six fixes from this week and the new reactions pill."),
        ("obviyus", "Release build is red again"),
        ("obviyus", "Can you take a look, Pacino?"),
        ("tool", "pnpm build:ios"),
        (
            "agent",
            "The last merge didn’t update the **cache key**, so CI restored the old `ios-build-v12` "
                + "toolchain. I cleared the cache and the build is green now."),
        ("josh", "Will my open PR pick up the fix?"),
        ("agent", "Yes. Rebase on **main** and the next CI run will use the new cache."),
        ("you", "Can we catch this before it breaks main again?"),
        ("agent", "Yes, I’ll add a PR check for cache key mismatches."),
        ("mariana", "Can you share the log?"),
        ("agent", "Posted it in the release thread. The run took **4 min 12 s**."),
    ]

    static func sharedChatMessages(now: Double) -> [OpenClawChatMessage] {
        var rows: [[String: Any]] = []
        var run = 0
        for (index, (author, text)) in self.sharedChatScript.enumerated() {
            let id = "shared-\(index)"
            if let (profile, name) = self.sharedChatPeople[author] {
                run += 1
                rows.append(["role": "user", "content": text, "__openclaw": [
                    "id": id, "senderIdentity": ["type": "profile", "id": profile],
                    "senderId": profile, "senderName": name,
                ]])
            } else if author == "tool" {
                let call = "\(id)-call"
                let meta = ["id": id, "runId": "shared-run-\(run)"]
                rows.append(["role": "assistant", "__openclaw": meta, "content": [[
                    "type": "toolCall", "id": call, "name": "exec", "arguments": ["command": text],
                ]]])
                rows.append([
                    "role": "toolResult", "toolCallId": call, "toolName": "exec", "content": "ok",
                    "__openclaw": ["id": "\(id)-result", "runId": "shared-run-\(run)"],
                ])
            } else {
                rows.append([
                    "role": "assistant", "content": text, "stopReason": "stop",
                    "__openclaw": ["id": id, "runId": "shared-run-\(run)"],
                ])
            }
        }
        return rows.enumerated().compactMap { index, row in
            // Forty-five seconds apart, ending now.
            var dated = row
            dated["timestamp"] = Int(now) - (rows.count - index) * 45000
            guard let data = try? JSONSerialization.data(withJSONObject: dated) else { return nil }
            return try? JSONDecoder().decode(OpenClawChatMessage.self, from: data)
        }
    }
}
