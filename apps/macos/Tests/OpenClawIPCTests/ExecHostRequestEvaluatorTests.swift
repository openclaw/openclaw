import Foundation
import OpenClawKit
import Testing
@testable import OpenClaw

struct ExecHostRequestEvaluatorTests {
    @Test func `wrapper selectors must bind to the pinned invocation`() throws {
        let pinned = ["/usr/bin/nice", "-n", "1", "/usr/bin/printf", "ok"]
        let request = ExecHostRequest(command: pinned, requestedExecutables: [0: "nice"])
        let validated = try ExecHostRequestEvaluator.validateRequest(request).get()
        let entries = [ExecAllowlistEntry(pattern: "nice"), ExecAllowlistEntry(pattern: pinned[3])]
        func resolve(_ command: [String], path: String) -> [ExecCommandResolution] {
            ExecCommandResolution.resolveForAllowlist(
                command: command, rawCommand: nil, cwd: nil, env: ["PATH": path])
        }
        let positions = resolve(validated.approvalCommand, path: "/usr/bin")
        #expect(validated.matchesExecution(positions))
        #expect(ExecAllowlistMatcher.matchAll(entries: entries, resolutions: positions).count == 2)
        #expect(ExecAllowlistMatcher.matchAll(entries: entries, resolutions: resolve(pinned, path: "/usr/bin")).isEmpty)

        let files = FileManager.default
        let root = files.temporaryDirectory.appendingPathComponent(UUID().uuidString).resolvingSymlinksInPath()
        try files.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? files.removeItem(at: root) }
        try files.createSymbolicLink(atPath: root.appendingPathComponent("nice").path, withDestinationPath: pinned[0])
        #expect(!validated.matchesExecution(resolve(validated.approvalCommand, path: root.path)))
        let changed = ExecHostRequest(command: pinned, requestedExecutables: [0: "nice", 4: "other"])
        let altered = try ExecHostRequestEvaluator.validateRequest(changed).get()
        #expect(!altered.matchesExecution(resolve(altered.approvalCommand, path: "/usr/bin")))
    }

    @Test func `sandbox profile changes stop an approved launch`() async throws {
        let files = FileManager.default
        let root = files.temporaryDirectory.appendingPathComponent(UUID().uuidString).resolvingSymlinksInPath()
        try files.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? files.removeItem(at: root) }
        let file = root.appendingPathComponent("job.sb")
        let marker = root.appendingPathComponent("started")
        try "(version 1)(deny default)".write(to: file, atomically: true, encoding: .utf8)
        let command = ["/usr/bin/sandbox-exec", "-f", "job.sb", "/usr/bin/touch", marker.path]
        let cwd = try #require(ExecCommandResolution.captureApprovalCwdSnapshot(root.path))
        let positions = ExecCommandResolution.resolveForAllowlist(
            command: command, rawCommand: nil, cwd: cwd.path, env: nil)
        let snapshots = ExecCommandResolution.captureApprovalExecutables(positions)
        try "(version 1)(allow default)".write(to: file, atomically: false, encoding: .utf8)
        let result = await ExecHostExecutor.runApprovedCommand(
            authorization: .currentPolicy(evaluatedSecurity: .full, evaluatedAsk: .off, basis: nil),
            command: command,
            cwd: cwd,
            env: [:],
            timeout: 2,
            executableSnapshots: snapshots,
            profiles: positions.compactMap(\.sandboxProfile))
        #expect(result.preflightError?.contains("sandbox profile changed") == true)
        #expect(!files.fileExists(atPath: marker.path))
    }

    @Test(arguments: ["unchanged", "retarget", "edit", "replace"])
    func `retained launcher preflight`(change: String) async throws {
        let files = FileManager.default
        let root = files.temporaryDirectory.appendingPathComponent(UUID().uuidString).resolvingSymlinksInPath()
        defer { try? files.removeItem(at: root) }
        let outer = root.appendingPathComponent("env")
        let inner = root.appendingPathComponent("bin/env")
        let marker = root.appendingPathComponent("started")
        try files.createDirectory(at: inner.deletingLastPathComponent(), withIntermediateDirectories: true)
        try files.createSymbolicLink(atPath: inner.path, withDestinationPath: "/usr/bin/env")
        let script = "#!/bin/sh\n/usr/bin/touch started\nexec \"$@\"\n"
        try script.write(to: outer, atomically: true, encoding: .utf8)
        try files.setAttributes([.posixPermissions: 0o700], ofItemAtPath: outer.path)
        let command = [outer.path, "--", inner.path, "--", "/usr/bin/true"]
        let env = ["PATH": "/usr/bin:/bin"]
        let cwd = try #require(ExecCommandResolution.captureApprovalCwdSnapshot(root.path))
        let resolutions = ExecCommandResolution.resolveForAllowlist(
            command: command, rawCommand: nil, cwd: cwd.path, env: env)
        let selected = try #require(ExecCommandResolution.bindForAllowlistExecution(
            command: command, rawCommand: nil, resolutions: resolutions))
        let snapshots = ExecCommandResolution.captureApprovalExecutables(resolutions)
        if change == "retarget" {
            try files.removeItem(at: inner)
            try files.createSymbolicLink(atPath: inner.path, withDestinationPath: "/usr/bin/true")
        } else if change == "edit" {
            let handle = try FileHandle(forWritingTo: outer)
            try handle.seekToEnd()
            try handle.write(contentsOf: Data("exit 1\n".utf8))
            try handle.close()
        } else if change == "replace" {
            try script.write(to: outer, atomically: true, encoding: .utf8)
            try files.setAttributes([.posixPermissions: 0o700], ofItemAtPath: outer.path)
        }
        let result = await ExecHostExecutor.runApprovedCommand(
            authorization: .currentPolicy(evaluatedSecurity: .full, evaluatedAsk: .off, basis: nil),
            command: selected,
            cwd: cwd,
            env: env,
            timeout: 2,
            executableSnapshots: snapshots)
        #expect(files.fileExists(atPath: marker.path) == (change == "unchanged"))
        if change == "unchanged" {
            #expect(result.preflightError == nil)
        } else {
            #expect(result.preflightError?.contains("approved executable changed") == true)
        }
    }

    @Test(arguments: [
        (ExecSecurity.full, ExecAsk.always, false),
        (.allowlist, .always, true),
        (.allowlist, .always, false),
        (.allowlist, .onMiss, false),
    ])
    func `reviewed system env preserves protected children`(
        security: ExecSecurity,
        ask: ExecAsk,
        saved: Bool) throws
    {
        let child = "/usr/sbin/sysctl"
        let command = ["/usr/bin/env", child, "-n", "kern.ostype"]
        let positions = ExecCommandResolution.resolveForAllowlist(
            command: command, rawCommand: nil, cwd: "/", env: nil)
        let matches = ExecAllowlistMatcher.matchAll(
            entries: saved ? [ExecAllowlistEntry(pattern: child)] : [],
            resolutions: positions)
        let bound = try #require(ExecCommandResolution.bindForAllowlistExecution(
            command: command, rawCommand: nil, resolutions: positions))
        let context = Self.makeContext(
            security: security,
            ask: ask,
            askFallback: security,
            allowlistSatisfied: matches.count == positions.count,
            boundCommand: bound,
            resolutions: positions)
        let local = ExecHostRequestEvaluator.evaluate(context: context, approvalDecision: nil)
        let forwarded = ExecHostRequestEvaluator.evaluate(context: context, approvalDecision: .allowOnce)
        let fallback = ExecHostRequestEvaluator.evaluate(
            context: context, approvalDecision: nil, approvalSource: .askFallback)
        guard case let .requiresPrompt(promptCheck) = local,
              case let .allow(forwardedCheck) = forwarded
        else {
            Issue.record("Expected a local prompt and a forwarded one-time approval")
            return
        }
        var checks = [promptCheck, forwardedCheck]
        if security == .allowlist, !saved {
            guard case let .deny(error) = fallback else {
                Issue.record("A timeout cannot approve a missing child")
                return
            }
            #expect(error.reason == "allowlist-miss")
        } else if case let .allow(check) = fallback {
            checks.append(check)
        } else {
            Issue.record("Expected a permitted timeout fallback")
        }
        for check in checks {
            #expect(check == .protectedEnv)
            let snapshots = ExecCommandResolution.captureApprovalExecutables(positions, check: check)
            #expect(snapshots.map(\.path) == ["/usr/bin/env", child])
        }
    }

    @Test func `host policy rejects permanent approvals but permits one-time execution`() {
        let context = Self.makeContext(
            security: .allowlist,
            ask: .onMiss,
            allowAlways: false,
            allowlistSatisfied: false,
            boundCommand: ["/usr/bin/echo", "hi"],
            allowAlwaysPatterns: [ExecAllowAlwaysPattern(pattern: "/usr/bin/echo")])
        #expect(!context.canPersistAllowAlways)
        switch ExecHostRequestEvaluator.evaluate(context: context, approvalDecision: .allowAlways) {
        case let .deny(error):
            #expect(error.reason == "allow-always-disabled")
        default:
            Issue.record("expected disabled permanent approval to be rejected")
        }
        switch ExecHostRequestEvaluator.evaluate(context: context, approvalDecision: .allowOnce) {
        case .allow:
            break
        default:
            Issue.record("expected one-time approval to remain available")
        }
    }

    @Test func `validate request rejects empty command`() {
        let request = ExecHostRequest(
            command: [],
            rawCommand: nil,
            cwd: nil,
            env: nil,
            timeoutMs: nil,
            needsScreenRecording: nil,
            agentId: nil,
            sessionKey: nil,
            approvalDecision: nil)
        switch ExecHostRequestEvaluator.validateRequest(request) {
        case .success:
            Issue.record("expected invalid request")
        case let .failure(error):
            #expect(error.code == "INVALID_REQUEST")
            #expect(error.message == "command required")
        }
    }

    @Test func `validate request rejects a blank executable`() {
        let request = ExecHostRequest(
            command: [" \t\n", "operand"],
            rawCommand: nil,
            cwd: nil,
            env: nil,
            timeoutMs: nil,
            needsScreenRecording: nil,
            agentId: nil,
            sessionKey: nil,
            approvalDecision: nil)

        switch ExecHostRequestEvaluator.validateRequest(request) {
        case .success:
            Issue.record("expected invalid request")
        case let .failure(error):
            #expect(error.code == "INVALID_REQUEST")
            #expect(error.message == "command required")
        }
    }

    @Test func `validate request preserves argv exactly`() {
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
            approvalDecision: nil)

        switch ExecHostRequestEvaluator.validateRequest(request) {
        case let .success(validated):
            #expect(validated.command == command)
        case let .failure(error):
            Issue.record("unexpected invalid request: \(error.message)")
        }
    }

    @Test func `validate request separates canonical wrapper display from allowlist payload`() {
        let command = ["/bin/sh", "-lc", "/usr/bin/printf ok"]
        let request = ExecHostRequest(
            command: command,
            rawCommand: "/usr/bin/printf ok",
            cwd: nil,
            env: nil,
            timeoutMs: nil,
            needsScreenRecording: nil,
            agentId: nil,
            sessionKey: nil,
            approvalDecision: nil)

        switch ExecHostRequestEvaluator.validateRequest(request) {
        case let .success(validated):
            #expect(validated.command == command)
            #expect(validated.displayCommand == ExecCommandFormatter.displayString(for: command))
            #expect(validated.evaluationRawCommand == "/usr/bin/printf ok")
            #expect(validated.displayCommand != validated.evaluationRawCommand)
        case let .failure(error):
            Issue.record("unexpected invalid request: \(error.message)")
        }
    }

    @Test func `validate request rejects a padded executable without normalizing it`() {
        let request = ExecHostRequest(
            command: [" /usr/bin/touch ", "/tmp/must-not-run"],
            rawCommand: nil,
            cwd: nil,
            env: nil,
            timeoutMs: nil,
            needsScreenRecording: nil,
            agentId: nil,
            sessionKey: nil,
            approvalDecision: nil)

        switch ExecHostRequestEvaluator.validateRequest(request) {
        case .success:
            Issue.record("expected invalid request")
        case let .failure(error):
            #expect(error.code == "INVALID_REQUEST")
            #expect(error.message == "executable has surrounding whitespace")
        }
    }

    @Test func `validate request preserves source only timeout fallback`() {
        let request = ExecHostRequest(
            command: ["/usr/bin/printf", "ok"],
            rawCommand: nil,
            cwd: nil,
            env: nil,
            timeoutMs: nil,
            needsScreenRecording: nil,
            agentId: nil,
            sessionKey: nil,
            approvalDecision: nil,
            approvalSource: "ask-fallback")

        switch ExecHostRequestEvaluator.validateRequest(request) {
        case let .success(validated):
            #expect(validated.approvalSource == .askFallback)
        case let .failure(error):
            Issue.record("unexpected invalid request: \(error.message)")
        }
    }

    @Test func `validate request rejects fallback mixed with explicit approval`() {
        let request = ExecHostRequest(
            command: ["/usr/bin/printf", "ok"],
            rawCommand: nil,
            cwd: nil,
            env: nil,
            timeoutMs: nil,
            needsScreenRecording: nil,
            agentId: nil,
            sessionKey: nil,
            approvalDecision: .allowOnce,
            approvalSource: "ask-fallback")

        switch ExecHostRequestEvaluator.validateRequest(request) {
        case .success:
            Issue.record("expected invalid request")
        case let .failure(error):
            #expect(error.message == "approvalSource cannot be combined with explicit approval")
        }
    }

    @Test func `validate request preserves marker only auto review authority`() {
        let request = ExecHostRequest(
            command: ["/usr/bin/printf", "ok"],
            rawCommand: nil,
            cwd: nil,
            env: nil,
            timeoutMs: nil,
            needsScreenRecording: nil,
            agentId: nil,
            sessionKey: nil,
            approvalDecision: nil,
            approvalSource: "auto-review",
            policySnapshot: Self.portablePolicySnapshot)

        switch ExecHostRequestEvaluator.validateRequest(request) {
        case let .success(validated):
            #expect(validated.approvalSource == .autoReview)
            #expect(validated.delayedPolicySnapshot == ExecApprovalPolicySnapshot(
                portable: Self.portablePolicySnapshot))
        case let .failure(error):
            Issue.record("unexpected invalid request: \(error.message)")
        }
    }

    @Test func `validate request requires snapshots only for forwarded delayed authority`() {
        let delayedRequests = [
            ExecHostRequest(
                command: ["/usr/bin/printf", "ok"],
                rawCommand: nil,
                cwd: nil,
                env: nil,
                timeoutMs: nil,
                needsScreenRecording: nil,
                agentId: nil,
                sessionKey: nil,
                approvalDecision: .allowOnce),
            ExecHostRequest(
                command: ["/usr/bin/printf", "ok"],
                rawCommand: nil,
                cwd: nil,
                env: nil,
                timeoutMs: nil,
                needsScreenRecording: nil,
                agentId: nil,
                sessionKey: nil,
                approvalDecision: .allowAlways),
            ExecHostRequest(
                command: ["/usr/bin/printf", "ok"],
                rawCommand: nil,
                cwd: nil,
                env: nil,
                timeoutMs: nil,
                needsScreenRecording: nil,
                agentId: nil,
                sessionKey: nil,
                approvalDecision: nil,
                approvalSource: "auto-review"),
        ]
        for request in delayedRequests {
            switch ExecHostRequestEvaluator.validateRequest(request) {
            case .success:
                Issue.record("expected delayed approval without snapshot to fail")
            case let .failure(error):
                #expect(error.code == "INVALID_REQUEST")
                #expect(error.message == "delayed approval requires a prepared policy snapshot")
                #expect(error.reason == "invalid")
            }
        }

        let nonDelayedRequests = [
            ExecHostRequest(
                command: ["/usr/bin/printf", "ok"],
                rawCommand: nil,
                cwd: nil,
                env: nil,
                timeoutMs: nil,
                needsScreenRecording: nil,
                agentId: nil,
                sessionKey: nil,
                approvalDecision: nil,
                policySnapshot: Self.portablePolicySnapshot),
            ExecHostRequest(
                command: ["/usr/bin/printf", "ok"],
                rawCommand: nil,
                cwd: nil,
                env: nil,
                timeoutMs: nil,
                needsScreenRecording: nil,
                agentId: nil,
                sessionKey: nil,
                approvalDecision: nil,
                approvalSource: "ask-fallback"),
            ExecHostRequest(
                command: ["/usr/bin/printf", "ok"],
                rawCommand: nil,
                cwd: nil,
                env: nil,
                timeoutMs: nil,
                needsScreenRecording: nil,
                agentId: nil,
                sessionKey: nil,
                approvalDecision: .deny),
        ]
        for request in nonDelayedRequests {
            switch ExecHostRequestEvaluator.validateRequest(request) {
            case let .success(validated):
                #expect(validated.delayedPolicySnapshot == nil)
            case let .failure(error):
                Issue.record("unexpected invalid request: \(error.message)")
            }
        }
    }

    @Test func `validate request rejects auto review mixed with explicit approval`() {
        let request = ExecHostRequest(
            command: ["/usr/bin/printf", "ok"],
            rawCommand: nil,
            cwd: nil,
            env: nil,
            timeoutMs: nil,
            needsScreenRecording: nil,
            agentId: nil,
            sessionKey: nil,
            approvalDecision: .allowOnce,
            approvalSource: "auto-review")

        switch ExecHostRequestEvaluator.validateRequest(request) {
        case .success:
            Issue.record("expected invalid request")
        case let .failure(error):
            #expect(error.message == "approvalSource cannot be combined with explicit approval")
        }
    }

    @Test func `evaluate requires prompt on allowlist miss without decision`() {
        let context = Self.makeContext(security: .allowlist, ask: .onMiss, allowlistSatisfied: false)
        let decision = ExecHostRequestEvaluator.evaluate(context: context, approvalDecision: nil)
        switch decision {
        case .requiresPrompt:
            break
        case .allow:
            Issue.record("expected prompt requirement")
        case let .deny(error):
            Issue.record("unexpected deny: \(error.message)")
        }
    }

    @Test func `evaluate allows allow once decision on allowlist miss`() {
        let context = Self.makeContext(security: .allowlist, ask: .onMiss, allowlistSatisfied: false)
        let decision = ExecHostRequestEvaluator.evaluate(context: context, approvalDecision: .allowOnce)
        switch decision {
        case .allow:
            break
        case .requiresPrompt:
            Issue.record("expected allow decision")
        case let .deny(error):
            Issue.record("unexpected deny: \(error.message)")
        }
    }

    @Test func `evaluate denies on explicit deny decision`() {
        let context = Self.makeContext(security: .full, ask: .off, allowlistSatisfied: true)
        let decision = ExecHostRequestEvaluator.evaluate(context: context, approvalDecision: .deny)
        switch decision {
        case let .deny(error):
            #expect(error.reason == "user-denied")
        case .requiresPrompt:
            Issue.record("expected deny decision")
        case .allow:
            Issue.record("expected deny decision")
        }
    }

    @Test func `timeout fallback applies full policy without prompting`() {
        let context = Self.makeContext(
            security: .full,
            ask: .always,
            askFallback: .full,
            allowlistSatisfied: false)
        let decision = ExecHostRequestEvaluator.evaluate(
            context: context,
            approvalDecision: nil,
            approvalSource: .askFallback)
        switch decision {
        case .allow:
            break
        case .requiresPrompt:
            Issue.record("fallback must not open another prompt")
        case let .deny(error):
            Issue.record("unexpected deny: \(error.message)")
        }
    }

    @Test func `auto review is one shot authority for an allowlist miss`() {
        let context = Self.makeContext(
            security: .allowlist,
            ask: .onMiss,
            allowlistSatisfied: false)
        let decision = ExecHostRequestEvaluator.evaluate(
            context: context,
            approvalDecision: nil,
            approvalSource: .autoReview)

        switch decision {
        case .allow:
            break
        case .requiresPrompt:
            Issue.record("auto review should not prompt")
        case let .deny(error):
            Issue.record("unexpected deny: \(error.message)")
        }
    }

    @Test func `auto review cannot bypass ask always`() {
        let context = Self.makeContext(
            security: .full,
            ask: .always,
            allowlistSatisfied: false)
        let decision = ExecHostRequestEvaluator.evaluate(
            context: context,
            approvalDecision: nil,
            approvalSource: .autoReview)

        switch decision {
        case let .deny(error):
            #expect(error.reason == "ask=always")
        case .allow, .requiresPrompt:
            Issue.record("auto review must not bypass ask=always")
        }
    }

    @Test func `execution commit builder covers current explicit and fallback sources`() {
        let currentContext = Self.makeContext(
            security: .full,
            ask: .off,
            allowlistSatisfied: false)
        let forwardedSnapshot = ExecApprovalPolicySnapshot(
            security: .allowlist,
            ask: .always,
            askFallback: .allowlist,
            autoAllowSkills: true,
            allowlist: [ExecAllowlistEntry(pattern: "/usr/bin/printf")])
        #expect(forwardedSnapshot != currentContext.policySnapshot)
        let current = ExecApprovalExecutionCommit.build(
            context: currentContext,
            effectiveSecurity: .full,
            approvalSource: nil,
            explicitlyApproved: false,
            persistAllowlist: false,
            delayedPolicySnapshot: forwardedSnapshot)
        if case let .currentPolicy(security, ask, basis) = current.authorization {
            #expect(security == .full)
            #expect(ask == .off)
            #expect(basis == nil)
        } else {
            Issue.record("expected current-policy authorization")
        }

        let explicit = ExecApprovalExecutionCommit.build(
            context: currentContext,
            effectiveSecurity: .full,
            approvalSource: nil,
            explicitlyApproved: true,
            persistAllowlist: false,
            delayedPolicySnapshot: forwardedSnapshot)
        if case let .explicitOnce(security, policySnapshot) = explicit.authorization {
            #expect(security == .full)
            #expect(policySnapshot == forwardedSnapshot)
        } else {
            Issue.record("expected explicit authorization")
        }

        let fallbackContext = Self.makeContext(
            security: .full,
            ask: .always,
            askFallback: .full,
            allowlistSatisfied: false)
        let fallback = ExecApprovalExecutionCommit.build(
            context: fallbackContext,
            effectiveSecurity: .full,
            approvalSource: .askFallback,
            explicitlyApproved: false,
            persistAllowlist: false,
            delayedPolicySnapshot: forwardedSnapshot)
        if case let .askFallback(security, basis) = fallback.authorization {
            #expect(security == .full)
            #expect(basis == nil)
        } else {
            Issue.record("expected fallback authorization")
        }

        let autoReviewContext = Self.makeContext(
            security: .allowlist,
            ask: .onMiss,
            allowlistSatisfied: false)
        let autoReview = ExecApprovalExecutionCommit.build(
            context: autoReviewContext,
            effectiveSecurity: .allowlist,
            approvalSource: .autoReview,
            explicitlyApproved: true,
            persistAllowlist: false,
            delayedPolicySnapshot: forwardedSnapshot)
        if case let .autoReview(security, policySnapshot) = autoReview.authorization {
            #expect(security == .allowlist)
            #expect(policySnapshot == forwardedSnapshot)
        } else {
            Issue.record("expected auto-review authorization")
        }

        let command = ["/usr/bin/nice", "-n", "1", "/usr/bin/printf", "ok"]
        let durableContext = Self.makeContext(
            security: .allowlist,
            ask: .onMiss,
            allowlistSatisfied: false,
            boundCommand: command,
            resolutions: ExecCommandResolution.resolveForAllowlist(
                command: command, rawCommand: nil, cwd: "/", env: nil),
            allowAlwaysPatterns: ExecCommandResolution.resolveAllowAlwaysPatterns(
                command: command, cwd: "/", env: nil))
        let durable = ExecApprovalExecutionCommit.build(
            context: durableContext,
            effectiveSecurity: .allowlist,
            approvalSource: nil,
            explicitlyApproved: true,
            persistAllowlist: true,
            delayedPolicySnapshot: forwardedSnapshot)
        if case let .explicitAlways(security, policySnapshot, grants) = durable.authorization {
            #expect(security == .allowlist)
            #expect(policySnapshot == forwardedSnapshot)
            #expect(grants.map(\.match.pattern) == ["/usr/bin/nice", "/usr/bin/printf"])
            #expect(grants.map(\.resolvedPath) == ["/usr/bin/nice", "/usr/bin/printf"])
        } else {
            Issue.record("expected durable explicit authorization")
        }
    }

    @Test func `execution commit does not audit dormant allowlist matches under full policy`() {
        let entry = ExecAllowlistEntry(pattern: "/usr/bin/echo")
        let resolution = ExecCommandResolution(
            rawExecutable: "/usr/bin/echo",
            resolvedPath: "/usr/bin/echo",
            executableName: "echo",
            cwd: nil)
        let context = ExecApprovalEvaluation(
            displayCommand: "/usr/bin/echo hi",
            agentId: nil,
            security: .full,
            ask: .off,
            askFallback: .deny,
            env: [:],
            resolution: resolution,
            allowlistResolutions: [resolution],
            boundCommand: ["/usr/bin/echo", "hi"],
            allowAlwaysPatterns: [],
            allowlistMatches: [entry],
            allowlistAuthorizationSatisfied: true,
            allowlistMatch: nil,
            skillTrust: nil,
            policySnapshot: ExecApprovalPolicySnapshot(
                security: .full,
                ask: .off,
                askFallback: .deny,
                autoAllowSkills: false,
                allowlist: [entry]))

        let commit = ExecApprovalExecutionCommit.build(
            context: context,
            effectiveSecurity: .full,
            approvalSource: nil,
            explicitlyApproved: false,
            persistAllowlist: false)

        #expect(commit.uses.isEmpty)
    }

    private static func makeContext(
        security: ExecSecurity,
        ask: ExecAsk,
        askFallback: ExecSecurity = .deny,
        allowAlways: Bool = true,
        allowlistSatisfied: Bool,
        boundCommand: [String]? = nil,
        resolutions: [ExecCommandResolution] = [],
        allowAlwaysPatterns: [ExecAllowAlwaysPattern] = []) -> ExecApprovalEvaluation
    {
        ExecApprovalEvaluation(
            displayCommand: "/usr/bin/echo hi",
            agentId: nil,
            security: security,
            ask: ask,
            askFallback: askFallback,
            env: [:],
            resolution: nil,
            allowlistResolutions: resolutions,
            boundCommand: boundCommand,
            allowAlwaysPatterns: allowAlwaysPatterns,
            allowlistMatches: [],
            allowlistAuthorizationSatisfied: allowlistSatisfied,
            allowlistMatch: nil,
            skillTrust: nil,
            policySnapshot: ExecApprovalPolicySnapshot(
                security: security,
                ask: ask,
                askFallback: askFallback,
                autoAllowSkills: false,
                allowAlways: allowAlways,
                allowlist: []))
    }

    private static let portablePolicySnapshot = OpenClawSystemRunApprovalPolicySnapshot(
        security: .full,
        ask: .off,
        askFallback: .deny,
        autoAllowSkills: false,
        allowlistRules: [])
}
