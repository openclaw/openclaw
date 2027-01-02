import Foundation
import OpenClawKit
import Testing
@testable import OpenClaw

struct ExecApprovalScopeTests {
    private static var warningJSON: String {
        get throws {
            try #require(String(data: JSONEncoder().encode(ExecLoginReview.warning), encoding: .utf8))
        }
    }

    @Test @MainActor func `full login warning survives the pending approval round trip`() throws {
        let payload = try #"""
        {"approval":{
          "id":"scope-approval","status":"pending","urlPath":"/approve/scope-approval",
          "createdAtMs":100,"expiresAtMs":200,
          "presentation":{"kind":"exec","commandText":"echo ok","warningText":\#(Self.warningJSON),
          "host":"node","nodeId":"node-lab-east","agentId":"main",
          "allowedDecisions":["allow-once","allow-always","deny"]}
        }}
        """#
        let decoded = try NodeAppModel._test_decodeUnifiedExecApprovalPrompt(payload, approvalID: "scope-approval")
        let pending = try #require(decoded)
        #expect(pending.reviewDecisions == [.deny])
        let evidence = payload.replacingOccurrences(
            of: #""approval":"#, with: #""reviewEvidence":"/work/dev","approval":"#)
        let privatePrompt = try NodeAppModel._test_decodeUnifiedExecApprovalPrompt(
            evidence, approvalID: "scope-approval")
        let prompt = try #require(privatePrompt)
        for invalid in [" ", "…[truncated]"] {
            let rejected = try NodeAppModel._test_decodeUnifiedExecApprovalPrompt(
                evidence.replacingOccurrences(of: "/work/dev", with: invalid), approvalID: "scope-approval")
            #expect(rejected?.reviewDecisions == [.deny])
        }
        let live = try #"""
        {"id":"scope-approval","commandText":"echo ok","warningText":\#(Self.warningJSON),
        "host":"node","nodeId":"node-lab-east","agentId":"main","expiresAtMs":200,
        "loginOperation":"\#(String(repeating: "a", count: 64))","cwd":"/work/dev",
        "allowedDecisions":["allow-once","allow-always","deny"]}
        """#
        #expect(pending.withLoginDirectory(from: Data(live.utf8)).loginCwd == prompt.loginCwd)
        #expect(ApprovalOrigin(prompt: prompt).rows.contains { $0.value == "/work/dev" })
        for path in ["/work/report dev", "/work/report dev ", "/work/report  dev"] {
            let detail = live.replacingOccurrences(of: "/work/dev", with: path)
            let offer = pending.withLoginDirectory(from: Data(detail.utf8))
            #expect(offer.loginCwd == path)
            #expect(ApprovalOrigin(prompt: offer).rows.contains { $0.value == "\"\(path)\"" })
        }
        let grant = #""scope":{"kind":"standing-grant","automation":"Nightly","command":"echo ok","expiresInDays":7},"#
        let scoped = live.replacingOccurrences(of: #""cwd":"#, with: grant + #""cwd":"#)
        #expect(pending.withLoginDirectory(from: Data(scoped.utf8)).reviewDecisions == [.deny])
        #expect(prompt.reviewDecisions == [.deny, .allowAlways, .allowOnce])
        for key in ["scope-approval", "echo ok", "node-lab-east", "main", "/work/dev", "200"] {
            let stale = live.replacingOccurrences(of: key, with: "…[truncated]")
            #expect(pending.withLoginDirectory(from: Data(stale.utf8)).reviewDecisions == [.deny])
        }
        let restored = try JSONDecoder().decode(
            NodeAppModel.ExecApprovalPrompt.self,
            from: JSONEncoder().encode(prompt))
        #expect(restored.warningText == ExecLoginReview.warning)
        #expect(restored.allowedDecisions == ["allow-once", "allow-always", "deny"])
        #expect(restored.cardDecisions == [.deny])
        #expect(restored.reviewDecisions == [.deny])
        #expect(restored.loginCwd == nil)
        let startup = ExecLoginReview.warning.components(separatedBy: "\n\n")[0]
        let scope = ExecApprovalScope.standingGrant(automation: "Nightly", command: "echo ok", expiresInDays: 7)
        for choices in [restored.cardDecisions, prompt.reviewDecisions, restored.cardDecisions] {
            let always = choices.contains(.allowAlways)
            let text = ExecLoginReview.attributedWarning(ExecLoginReview.warning + "\nExtra", offersAlways: always)
            #expect(String(text.characters) == (always ? ExecLoginReview.warning : startup) + "\nExtra")
            let summary = scope.summary(offersAlways: always)
            #expect(summary.contains("Nightly") && summary.contains("7"))
            #expect(summary.contains("Always allow") == always)
        }
        #expect(LiveActivityCoordinator.approvalInput(restored).allowedDecisions == ["deny"])
        let decodedOrdinary = try NodeAppModel._test_decodeUnifiedExecApprovalPrompt(
            evidence.replacingOccurrences(of: Self.warningJSON, with: #""Other warning""#),
            approvalID: "scope-approval")
        let ordinary = try #require(decodedOrdinary)
        #expect(ordinary.loginCwd == nil)
        #expect(ordinary.cardDecisions == [.deny, .allowOnce])
        #expect(LiveActivityCoordinator.approvalInput(ordinary).allowedDecisions.contains("allow-once"))
    }

    @Test @MainActor func `login review needs a complete destination before offering either allow`() throws {
        for (origin, complete) in [
            ("", false),
            (#""host":"node","#, false),
            (#""host":"node","nodeId":"   ","#, false),
            (#""host":"gateway","#, true),
        ] {
            let payload = try #"""
            {"approval":{
              "id":"scope-approval","status":"pending","urlPath":"/approve/scope-approval",
              "createdAtMs":100,"expiresAtMs":200,
              "presentation":{"kind":"exec","commandText":"echo ok","warningText":\#(Self.warningJSON),
              \#(origin)"allowedDecisions":["allow-once","allow-always","deny"]}
            }}
            """#
            let decoded = try NodeAppModel._test_decodeUnifiedExecApprovalPrompt(payload, approvalID: "scope-approval")
            let pending = try #require(decoded)
            let live = try #"""
            {"id":"scope-approval","commandText":"echo ok","warningText":\#(Self.warningJSON),
            \#(origin)"expiresAtMs":200,"cwd":"/work/prod","loginOperation":"\#(String(repeating: "b", count: 64))",
            "allowedDecisions":["allow-once","allow-always","deny"]}
            """#
            let prompt = pending.withLoginDirectory(from: Data(live.utf8))
            #expect(prompt.allowsAllowOnce == complete)
            #expect(prompt.allowsAllowAlways == complete)
            #expect(prompt.allowsDeny)
            #expect(prompt.reviewDecisions == (complete ? [.deny, .allowAlways, .allowOnce] : [.deny]))
        }
    }

    private static let scopes: [(json: String?, summary: String?, command: String?)] = [
        (nil, nil, nil),
        (
            #"{"kind":"standing-grant","automation":"Daily digest","command":"echo digest"}"#,
            #"Always allow runs this exact command for "Daily digest" without asking, until revoked (revocable)"#,
            "echo digest"),
        (
            #"{"kind":"standing-grant","automation":"Daily digest","command":"echo digest","expiresInDays":7}"#,
            #"Always allow runs this exact command for "Daily digest" without asking, for 7 days (revocable)"#,
            "echo digest"),
        (
            #"""
            {"kind":"message-send","target":"email","recipientCount":2,
             "recipients":["a@example.test","b@example.test"],"audience":"external"}
            """#,
            "Sends to 2 recipient(s) via email",
            nil),
        (
            #"{"kind":"payment","amount":"12.50","currency":"USD","target":"Example Shop"}"#,
            "Pays 12.50 USD to Example Shop",
            nil),
        (
            #"{"kind":"external-post","target":"Example Forum","visibility":"public"}"#,
            "Posts externally to Example Forum",
            nil),
        (
            #"{"kind":"participant-session-grant","participant":"Carol","tool":"write"}"#,
            nil,
            nil),
    ]

    @Test(arguments: ["exec", "plugin"])
    @MainActor func `canonical approval scope reaches the card and survives caching`(_ kind: String) throws {
        for scope in Self.scopes
            where kind == "plugin" || scope.json?.contains("participant-session-grant") != true
        {
            let fields = kind == "exec"
                ? #""commandText":"echo digest""#
                : #""title":"Review action","description":"Review this action.","severity":"warning""#
            let scopeField = scope.json.map { #","scope":\#($0)"# } ?? ""
            let payload = #"""
            {"approval":{
              "id":"scope-approval","status":"pending","urlPath":"/approve/scope-approval",
              "createdAtMs":100,"expiresAtMs":200,
              "presentation":{"kind":"\#(kind)",\#(fields),
              "allowedDecisions":["allow-once","allow-always","deny"]\#(scopeField)}
            }}
            """#
            let decodedPrompt = try NodeAppModel._test_decodeUnifiedExecApprovalPrompt(
                payload,
                approvalID: "scope-approval")
            let prompt = try #require(decodedPrompt)
            #expect(prompt.scope?.summary == scope.summary)
            #expect(prompt.scope?.command == scope.command)
            #expect(prompt.allowedDecisions == ["allow-once", "allow-always", "deny"])

            let restored = try JSONDecoder().decode(
                NodeAppModel.ExecApprovalPrompt.self,
                from: JSONEncoder().encode(prompt))
            #expect(restored.scope == prompt.scope)
            #expect(restored.scope?.summary == scope.summary)
        }
    }

    @Test @MainActor func `standing grant uses the complete exec command after caching`() throws {
        let prefix = "echo " + String(repeating: "x", count: 251)
        let command = prefix + " final-argument"
        let payload = #"""
        {"approval":{
          "id":"scope-approval","status":"pending","urlPath":"/approve/scope-approval",
          "createdAtMs":100,"expiresAtMs":200,
          "presentation":{"kind":"exec","commandText":"\#(command)",
          "allowedDecisions":["allow-once","allow-always","deny"],
          "scope":{"kind":"standing-grant","automation":"Daily digest","command":"\#(prefix)"}}
        }}
        """#
        let decoded = try NodeAppModel._test_decodeUnifiedExecApprovalPrompt(payload, approvalID: "scope-approval")
        let prompt = try #require(decoded)
        let restored = try JSONDecoder().decode(
            NodeAppModel.ExecApprovalPrompt.self,
            from: JSONEncoder().encode(prompt))
        #expect(restored.scope?.command == command)
    }

    @Test @MainActor func `cached prompts from older apps have no scope`() throws {
        let payload = #"""
        {"id":"old-approval","kind":"exec","gatewayStableID":"test-gateway",
         "commandText":"echo old","allowedDecisions":["allow-once","deny"]}
        """#
        let prompt = try JSONDecoder().decode(
            NodeAppModel.ExecApprovalPrompt.self,
            from: Data(payload.utf8))
        #expect(prompt.scope == nil)
        #expect(prompt.commandText == "echo old")
    }
}
