import CryptoKit
import Foundation
import OpenClawKit
import Testing
@testable import OpenClaw

struct ExecApprovalsSocketAuthTests {
    @Test
    func `only authenticated format checks confirm the writer without prompting or running`() async throws {
        let root = temporaryDirectoryForTests().appendingPathComponent(String(UUID().uuidString.prefix(12)))
        try FileManager().createDirectory(at: root, withIntermediateDirectories: false)
        defer { try? FileManager().removeItem(at: root) }
        let socketPath = root.appendingPathComponent("exec.sock").path
        let server = ExecApprovalsSocketServer(
            socketPath: socketPath,
            token: "test-token",
            onPrompt: { _ in
                Issue.record("format check requested approval")
                return .deny
            },
            onExec: { _ in
                Issue.record("format check executed a command")
                return ExecHostResponse(type: "exec-res", id: "test", ok: false, payload: nil, error: nil)
            },
            onUnexpectedStop: { _ in })
        do {
            try #require(await server.start())
            for (format, token, expected) in [
                ("sha256:cwd-argv:v2:", "test-token", true),
                ("sha256:cwd-argv:v1:", "test-token", false),
                ("sha256:cwd-argv:v2:", "wrong", false),
            ] {
                let json = try #require(String(data: JSONEncoder().encode(format), encoding: .utf8))
                let nonce = UUID().uuidString
                let ts = Int(Date().timeIntervalSince1970 * 1000)
                let mac = HMAC<SHA256>.authenticationCode(
                    for: Data("\(nonce):\(ts):\(json)".utf8),
                    using: SymmetricKey(data: Data(token.utf8)))
                let request = ExecHostSocketRequest(
                    type: "exec-approval-format",
                    id: UUID().uuidString,
                    nonce: nonce,
                    ts: ts,
                    hmac: mac.map { String(format: "%02x", $0) }.joined(),
                    requestJson: json)
                let response = try await ExecApprovalsSocketTestSupport.roundTrip(
                    socketPath: socketPath, message: request, response: ExecHostResponse.self)
                #expect(response.id == request.id)
                #expect(response.ok == expected)
                if token == "wrong" {
                    #expect(response.error?.reason == "hmac")
                } else {
                    #expect(response.type == "exec-approval-format-res")
                }
            }
        } catch {
            await server.stop().value
            throw error
        }
        await server.stop().value
    }

    @Test
    func `timing safe hex compare matches equal strings`() {
        #expect(timingSafeHexStringEquals(String(repeating: "a", count: 64), String(repeating: "a", count: 64)))
    }

    @Test
    func `timing safe hex compare rejects mismatched strings`() {
        let expected = String(repeating: "a", count: 63) + "b"
        let provided = String(repeating: "a", count: 63) + "c"
        #expect(!timingSafeHexStringEquals(expected, provided))
    }

    @Test
    func `timing safe hex compare rejects different length strings`() {
        #expect(!timingSafeHexStringEquals(String(repeating: "a", count: 64), "deadbeef"))
    }

    @Test(arguments: [false, true])
    func `minimum timestamp is rejected before authentication without overflow`(atRequestLimit: Bool) async throws {
        #expect(!execHostTimestampIsFresh(nowMs: 1_700_000_000_000, requestMs: Int.min))
        let root = try ExecApprovalsSocketTestSupport.makeRoot()
        defer { try? FileManager().removeItem(at: root) }
        let socketPath = root.appendingPathComponent("exec.sock").path
        let server = ExecApprovalsSocketTestSupport.makeServer(socketPath: socketPath)
        do {
            try #require(await server.start())
            let payload = try JSONEncoder().encode(ExecHostRequest(command: ["/usr/bin/true"]))
            let requestJson = try #require(String(data: payload, encoding: .utf8))
            var message = ExecHostSocketRequest(
                type: "exec",
                id: "timestamp-test",
                nonce: "nonce",
                ts: Int.min,
                hmac: "unauthenticated",
                requestJson: requestJson)
            if atRequestLimit {
                let overhead = try JSONEncoder().encode(message).count
                message.requestJson += String(repeating: " ", count: 1_048_576 - overhead)
                #expect(try JSONEncoder().encode(message).count == 1_048_576)
            }
            let response = try await ExecApprovalsSocketTestSupport.roundTrip(
                socketPath: socketPath,
                message: message,
                response: ExecHostResponse.self)
            #expect(response.type == "exec-res")
            #expect(response.id == "timestamp-test")
            #expect(!response.ok)
            #expect(response.error?.code == "INVALID_REQUEST")
            #expect(response.error?.reason == "ttl")
        } catch {
            await server.stop().value
            throw error
        }
        await server.stop().value
    }

    @Test
    func `exec host limiter preserves small output`() {
        #expect(ExecHostOutputLimiter.truncate("hello") == "hello")
    }

    @Test
    func `exec host limiter preserves a valid utf8 tail`() {
        let input = String(repeating: "x", count: 2 * 1024 * 1024) + "✅"
        let limited = ExecHostOutputLimiter.truncate(input)

        #expect(limited.hasPrefix("... (truncated) "))
        #expect(limited.hasSuffix("✅"))
        #expect(limited.utf8.count <= ExecHostOutputLimiter.maxOutputFieldBytes)
    }

    @Test
    func `exec host limiter keeps escaped output below the jsonl cap`() throws {
        let escaped = String(repeating: "\u{0}", count: 2 * 1024 * 1024)
        let limited = ExecHostOutputLimiter.truncate(escaped)
        let response = ExecHostResponse(
            type: "exec-res",
            id: "test",
            ok: true,
            payload: ExecHostRunResult(
                exitCode: 0,
                timedOut: false,
                success: true,
                stdout: limited,
                stderr: limited,
                error: nil),
            error: nil)

        #expect(try JSONEncoder().encode(response).count < ExecHostOutputLimiter.maxJsonlResponseBytes)
    }

    @Test
    func `exec host limiter bounds real command output`() async {
        let result = await ShellExecutor.runDetailed(
            command: [
                "/usr/bin/perl",
                "-e",
                "print 'x' x (2 * 1024 * 1024); print STDERR 'y' x (2 * 1024 * 1024);",
            ],
            cwd: nil,
            env: nil,
            timeout: 10)

        #expect(ExecHostOutputLimiter.truncate(result.stdout).utf8.count <= ExecHostOutputLimiter.maxOutputFieldBytes)
        #expect(ExecHostOutputLimiter.truncate(result.stderr).utf8.count <= ExecHostOutputLimiter.maxOutputFieldBytes)
        #expect(result.exitCode == 0)
    }

    @Test
    func `socket decoded argv reaches executor without token normalization`() async throws {
        let command = ["/usr/bin/printf", "<%s>|<%s>", "  padded  ", "-n"]
        let request = ExecHostRequest(
            command: command,
            rawCommand: nil,
            cwd: nil,
            env: nil,
            timeoutMs: nil,
            needsScreenRecording: nil,
            agentId: nil,
            sessionKey: nil,
            approvalDecision: .allowOnce,
            policySnapshot: Self.policySnapshot)
        let requestJSON = try JSONEncoder().encode(request)
        let socketDecodedRequest = try JSONDecoder().decode(ExecHostRequest.self, from: requestJSON)

        let validated: ExecHostValidatedRequest
        switch ExecHostRequestEvaluator.validateRequest(socketDecodedRequest) {
        case let .success(request):
            validated = request
        case let .failure(error):
            Issue.record("unexpected invalid request: \(error.message)")
            return
        }
        let result = await ShellExecutor.runDetailed(
            command: validated.command,
            cwd: nil,
            env: nil,
            timeout: 2)

        #expect(validated.command == command)
        #expect(validated.displayCommand == ExecCommandFormatter.displayString(for: command))
        #expect(result.stdout == "<  padded  >|<-n>")
        #expect(result.exitCode == 0)
    }

    @Test
    func `socket serialization preserves timeout fallback provenance`() throws {
        let request = ExecHostRequest(
            command: ["/usr/bin/printf", "ok"],
            rawCommand: nil,
            cwd: nil,
            env: nil,
            timeoutMs: nil,
            needsScreenRecording: nil,
            agentId: "main",
            sessionKey: "agent:main:main",
            approvalDecision: nil,
            approvalSource: "ask-fallback")

        let decoded = try JSONDecoder().decode(
            ExecHostRequest.self,
            from: JSONEncoder().encode(request))
        #expect(decoded.approvalSource == "ask-fallback")
        #expect(decoded.approvalDecision == nil)
    }

    @Test
    func `socket decodes TypeScript auto review policy snapshot`() throws {
        let requestJSON = Data(#"""
        {
          "command": ["/usr/bin/printf", "ok"],
          "agentId": "main",
          "sessionKey": "agent:main:main",
          "approvalSource": "auto-review",
          "policySnapshot": {
            "security": "allowlist",
            "ask": "on-miss",
            "askFallback": "deny",
            "autoAllowSkills": true,
            "allowlistRules": [
              {"pattern": "/ä"},
              {"pattern": "/A", "source": "allow-always"},
              {"pattern": "/"},
              {"pattern": "/"},
              {"pattern": "/A"}
            ]
          }
        }
        """#.utf8)

        let decoded = try JSONDecoder().decode(ExecHostRequest.self, from: requestJSON)
        #expect(decoded.approvalSource == "auto-review")
        #expect(decoded.approvalDecision == nil)
        #expect(decoded.policySnapshot?.allowlistRules == [
            OpenClawSystemRunApprovalPolicySnapshot.Rule(pattern: "/"),
            OpenClawSystemRunApprovalPolicySnapshot.Rule(pattern: "/A"),
            OpenClawSystemRunApprovalPolicySnapshot.Rule(pattern: "/A", source: .allowAlways),
            OpenClawSystemRunApprovalPolicySnapshot.Rule(pattern: "/ä"),
        ])
        switch ExecHostRequestEvaluator.validateRequest(decoded) {
        case let .success(validated):
            #expect(validated.delayedPolicySnapshot == ExecApprovalPolicySnapshot(
                security: .allowlist,
                ask: .onMiss,
                askFallback: .deny,
                autoAllowSkills: true,
                allowlist: [
                    ExecAllowlistEntry(pattern: "/"),
                    ExecAllowlistEntry(pattern: "/A"),
                    ExecAllowlistEntry(pattern: "/A", source: "allow-always"),
                    ExecAllowlistEntry(pattern: "/ä"),
                ]))
        case let .failure(error):
            Issue.record("unexpected invalid request: \(error.message)")
        }
    }

    private static let policySnapshot = OpenClawSystemRunApprovalPolicySnapshot(
        security: .full,
        ask: .off,
        askFallback: .deny,
        autoAllowSkills: false,
        allowlistRules: [])
}
