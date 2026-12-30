#if DEBUG
import Foundation
import OpenClawChatUI

enum ArtifactFixture {
    static let isEnabled = ProcessInfo.processInfo.arguments.contains("--openclaw-artifact-fixture")
    private static let path = "/__openclaw__/canvas/documents/release-plan/index.html"

    static func messages(at now: Double) -> [OpenClawChatMessage]? {
        guard self.isEnabled, let widget = self.widget else { return nil }
        let turns: [(role: String, content: [OpenClawChatMessageContent])] = [
            ("user", [.init(type: "text", text: "How does a release go out, and what is the rollout config?")]),
            ("assistant", [.init(type: "text", text: """
            ```mermaid
            flowchart TD
              A[Freeze the branch] --> B[Build candidate]
              B --> C{Checks pass?}
              C -- No --> D[Fix on the branch] --> B
              C -- Yes --> E[Retake screenshots]
              E --> F[Get sign-off]
              F --> G[Ship to 10%]
              G --> H{Crash rate normal?}
              H -- No --> I[Roll back] --> D
              H -- Yes --> J[Ship to everyone]
            ```

            ```json
            {
              "channel": "stable",
              "stages": [
                { "name": "canary", "percent": 1, "hours": 6 },
                { "name": "early", "percent": 10, "hours": 24 },
                { "name": "half", "percent": 50, "hours": 24 },
                { "name": "everyone", "percent": 100, "hours": 0 }
              ],
              "rollback": {
                "automatic": true,
                "crashRate": 0.02,
                "window": "15m"
              },
              "signOff": ["release", "design"],
              "notify": "#releases",
              "freeze": {
                "from": "Thursday",
                "until": "Friday"
              }
            }
            ```
            """)]),
            ("user", [.init(type: "text", text: "Can you turn the release plan into something I can check off?")]),
            ("assistant", [
                .init(type: "text", text: "Here is the plan. Tick each step as you go."),
                widget,
            ]),
            ("user", [.init(type: "text", text: "What should I watch out for?")]),
            ("assistant", [.init(type: "text", text: """
            Three things usually slow this down:

            1. **Screenshots.** Retake them after the last visual change, not before.
            2. **Sign-off.** Ask early. A reviewer who sees it on Thursday can't unblock Friday.
            3. **Rollback.** Write the steps down while nothing is on fire.

            Everything else on the list can move by a day without anyone noticing.
            """)]),
        ]
        return turns.enumerated().map { index, turn in
            OpenClawChatMessage(
                role: turn.role,
                content: turn.content,
                timestamp: now - Double(turns.count - index) * 60000,
                transcriptMessageID: "fixture-artifact-\(index)",
                stopReason: turn.role == "assistant" ? "stop" : nil)
        }
    }

    static func resource(for path: String) -> OpenClawChatWidgetResource? {
        guard self.isEnabled, path == self.path,
              let url = URL(string: "data:text/html;base64,\(Data(self.page.utf8).base64EncodedString())")
        else { return nil }
        return OpenClawChatWidgetResource(url: url)
    }

    private static var widget: OpenClawChatMessageContent? {
        try? JSONDecoder().decode(OpenClawChatMessageContent.self, from: Data("""
        {"type":"canvas","preview":{"kind":"canvas","surface":"assistant_message","render":"url",
        "title":"Release plan","preferredHeight":300,"url":"\(self.path)","viewId":"release-plan","sandbox":"scripts"}}
        """.utf8))
    }

    private static let page = """
    <!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1"><style>
    :root{color-scheme:light dark;font:16px -apple-system,sans-serif}
    body{margin:0;padding:20px}h1{font-size:20px;margin:0 0 4px}p{margin:0 0 16px;opacity:.65}
    label{display:flex;gap:12px;align-items:center;padding:12px 0;border-top:1px solid #8883}
    input[type=checkbox]{width:22px;height:22px;accent-color:#d0342c}
    button{font:inherit;font-weight:600;padding:10px 18px;border:0;border-radius:99px;background:#d0342c;color:#fff}
    </style></head><body><h1>Release plan</h1><p><span id="done">0</span> of 5 done</p>
    <div id="steps"></div><p></p><button id="count">Tapped 0 times</button><script>
    const steps=["Freeze the branch","Retake screenshots","Get sign-off","Ship to 10%","Ship to everyone"];
    document.getElementById("steps").innerHTML=steps.map(s=>`<label><input type=checkbox>${s}</label>`).join("");
    const done=()=>document.getElementById("done").textContent=document.querySelectorAll(":checked").length;
    document.addEventListener("change",done);
    let taps=0;const button=document.getElementById("count");
    button.onclick=()=>button.textContent=`Tapped ${++taps} times`;
    </script></body></html>
    """
}

extension LocalFixtureChatTransport {
    func resolveInlineWidgetResource(
        path: String,
        replacing failedResource: OpenClawChatWidgetResource?) async -> OpenClawChatWidgetResource?
    {
        failedResource == nil ? ArtifactFixture.resource(for: path) : nil
    }
}
#endif
