import Foundation
import OpenClawKit

@MainActor
enum ExecHostExecutor {
    static func handle(_ request: ExecHostRequest) async -> ExecHostResponse {
        guard !Task.isCancelled else { return self.cancelledResponse() }
        switch ExecHostRequestEvaluator.validateRequest(request) {
        case let .success(validated):
            return await self.execute(request, validatedRequest: validated)
        case let .failure(error):
            return self.errorResponse(error)
        }
    }

    private static func execute(
        _ request: ExecHostRequest,
        validatedRequest: ExecHostValidatedRequest) async -> ExecHostResponse
    {
        guard let approvedCwdSnapshot = ExecCommandResolution.captureApprovalCwdSnapshot(request.cwd)
        else {
            return self.errorResponse(
                code: "UNAVAILABLE",
                message: "Working directory does not exist, is inaccessible, or is not a directory.",
                reason: "cwd-unavailable")
        }

        let effectiveCwd = approvedCwdSnapshot.path
        let loginScripts = request.loginOperation == nil ? nil : request.loginScripts
        let context = await ExecApprovalEvaluator.evaluate(
            command: validatedRequest.approvalCommand,
            rawCommand: validatedRequest.evaluationRawCommand,
            displayCommand: validatedRequest.displayCommand,
            cwd: effectiveCwd,
            envOverrides: request.env,
            agentId: request.agentId,
            nodeId: request.nodeId,
            loginScripts: loginScripts,
            approvalDecision: request.approvalDecision,
            approvalSource: validatedRequest.approvalSource)
        guard !Task.isCancelled else { return self.cancelledResponse() }
        if let reason = context.unavailableReason {
            return self.errorResponse(
                code: "UNAVAILABLE",
                message: reason,
                reason: "approval-read-failed")
        }
        let approvalSource = validatedRequest.approvalSource
        let security = ExecHostRequestEvaluator.effectiveSecurity(
            policy: context.policySnapshot,
            approvalSource: approvalSource)
        let wrapperRequest = request.requestedExecutables == nil ? nil : validatedRequest
        let policy = ExecHostRequestEvaluator.evaluate(
            context: context,
            approvalDecision: request.approvalDecision,
            approvalSource: approvalSource,
            wrapperRequest: wrapperRequest)
        let check: ExecApprovalExecutableSnapshot.Check
        switch policy {
        case let .deny(error):
            return self.errorResponse(error)
        case let .allow(required), let .requiresPrompt(required):
            check = required
        }
        let executableSnapshots = ExecCommandResolution.captureApprovalExecutables(
            context.allowlistResolutions + [ExecCommandResolution.resolve(
                command: validatedRequest.command, cwd: effectiveCwd, env: context.env)].compactMap(\.self),
            check: check)
        if executableSnapshots.isEmpty, context.allowlistResolutions.contains(where: \.retainsInvocation) {
            return self.errorResponse(
                code: "UNAVAILABLE",
                message: "SYSTEM_RUN_DENIED: cannot verify the selected command. " +
                    "Check program paths and execute permission. Approval requires read access " +
                    "to the programs and any sandbox profile file.",
                reason: "approval-required")
        }
        let independent = if case .allow = policy {
            security == .full && approvalSource == nil &&
                request.approvalDecision == nil && request.loginOperation == nil
        } else {
            false
        }
        let login = context.requiresLoginReview
        let forwarded = request.approvalDecision == .allowOnce || request.approvalDecision == .allowAlways
        if (request.loginOperation != nil && request.loginOperation != context.loginOperation?.identifier) ||
            (login && !independent && (approvalSource == .autoReview || (forwarded && request.loginOperation == nil) ||
                    context.loginOperation == nil || executableSnapshots.isEmpty))
        {
            return self.errorResponse(
                code: "UNAVAILABLE",
                message: "SYSTEM_RUN_DENIED: review this login operation on an updated node.",
                reason: "approval-required")
        }
        var explicitlyApproved = approvalSource == .autoReview ||
            request.approvalDecision == .allowOnce ||
            request.approvalDecision == .allowAlways
        var persistAllowlist = request.approvalDecision == .allowAlways

        if case .requiresPrompt = policy {
            let prompt = ExecApprovalPromptRequest(
                local: context, cwd: effectiveCwd, sessionKey: request.sessionKey, nodeId: request.nodeId)
            guard let decision = await ExecApprovalsPromptPresenter.prompt(
                prompt,
                timeoutMs: execApprovalsSocketTimeoutMs),
                prompt.allowedDecisions?.contains(decision) == true
            else {
                return self.errorResponse(
                    code: "UNAVAILABLE",
                    message: "SYSTEM_RUN_DENIED: approval prompt closed without decision",
                    reason: "approval-cancelled")
            }

            explicitlyApproved = explicitlyApproved || decision != .deny
            persistAllowlist = decision == .allowAlways

            switch ExecHostRequestEvaluator.evaluate(
                context: context,
                approvalDecision: decision,
                approvalSource: approvalSource,
                wrapperRequest: wrapperRequest)
            {
            case let .deny(error):
                return self.errorResponse(error)
            case .allow:
                break
            case .requiresPrompt:
                return self.errorResponse(
                    code: "INVALID_REQUEST",
                    message: "unexpected approval state",
                    reason: "invalid")
            }
        }

        let authorizationBasis = context.authorizationBasis
        let reusableAuthorization = security == .allowlist &&
            !explicitlyApproved &&
            authorizationBasis != nil

        let useLocalBinding = reusableAuthorization && wrapperRequest == nil
        guard let executionCommand = useLocalBinding ? context.boundCommand : validatedRequest.command else {
            return self.errorResponse(
                code: "UNAVAILABLE",
                message: "SYSTEM_RUN_DENIED: reusable approval could not bind executable",
                reason: "allowlist-unbound")
        }

        if request.needsScreenRecording == true,
           let error = await PermissionManager.missingPermissions([.screenRecording])
        {
            return self.errorResponse(ExecHostError(
                code: error.code.rawValue,
                message: error.message,
                reason: "permission:screenRecording",
                details: error.details), type: "exec-res")
        }

        // Awaited policy, approval, and permission work cannot revive a closed caller.
        guard !Task.isCancelled else { return self.cancelledResponse() }
        let executionCommit = ExecApprovalExecutionCommit.build(
            context: context,
            effectiveSecurity: security,
            approvalSource: approvalSource,
            explicitlyApproved: explicitlyApproved,
            persistAllowlist: persistAllowlist,
            delayedPolicySnapshot: validatedRequest.delayedPolicySnapshot)
        let timeoutSec = request.timeoutMs.flatMap { Double($0) / 1000.0 }
        let env = context.env
        let profiles = context.allowlistResolutions.compactMap(\.sandboxProfile)
        let loginIsCurrent: @Sendable () -> Bool = {
            guard let expected = context.loginOperation else { return true }
            return ExecLoginApproval.operation(
                command: executionCommand,
                launchers: ExecLoginApproval.launchers(
                    command: executionCommand, cwd: approvedCwdSnapshot.path, env: env) ?? [],
                directory: approvedCwdSnapshot,
                env: request.env,
                agentId: context.agentId,
                nodeId: request.nodeId,
                loginScripts: loginScripts) == expected
        }
        if persistAllowlist || !executionCommit.uses.isEmpty, !loginIsCurrent() {
            return self.errorResponse(
                code: "UNAVAILABLE",
                message: "SYSTEM_RUN_DENIED: approved executable changed before execution",
                reason: "approval-required")
        }
        if case let .failure(error) = await ExecApprovalsStore.commitExecution(executionCommit) {
            return self.errorResponse(
                code: "UNAVAILABLE",
                message: "SYSTEM_RUN_DENIED: \(error.localizedDescription)",
                reason: "approval-store-unavailable")
        }

        // The owner's commit linearizes policy authorization. A closed native
        // request cannot use it; enqueue the bound command without another await.
        guard !Task.isCancelled else { return self.cancelledResponse() }
        let execution = Task.detached { () -> ShellExecutor.ShellResult in
            await self.runApprovedCommand(
                authorization: executionCommit.authorization,
                command: executionCommand,
                cwd: approvedCwdSnapshot,
                env: env,
                timeout: timeoutSec,
                executableSnapshots: executableSnapshots,
                profiles: profiles,
                loginIsCurrent: loginIsCurrent)
        }
        return await self.commandResponse(execution: execution)
    }

    nonisolated static func runApprovedCommand(
        authorization: ExecApprovalAuthorization,
        command: [String],
        cwd: ExecApprovalCwdSnapshot,
        env: [String: String],
        timeout: Double?,
        executableSnapshots: [ExecApprovalExecutableSnapshot] = [],
        profiles: [ExecCommandResolution.SandboxProfile] = [],
        loginIsCurrent: @escaping @Sendable () -> Bool = { true }) async -> ShellExecutor.ShellResult
    {
        await ShellExecutor.runDetailed(
            command: command,
            cwd: cwd.path,
            env: env,
            timeout: timeout,
            beforeSpawn: {
                guard !Task.isCancelled else { return "SYSTEM_RUN_CANCELLED: execution cancelled" }
                guard loginIsCurrent(), executableSnapshots.allSatisfy({
                    ExecCommandResolution.revalidateApprovalExecutable($0, cwd: cwd.path, env: env)
                }) else {
                    return "SYSTEM_RUN_DENIED: approved executable changed before execution"
                }
                guard profiles.allSatisfy(\.isCurrent) else {
                    return "SYSTEM_RUN_DENIED: sandbox profile changed before execution"
                }
                // Local policy is committed, but Gateway-derived trust can retire
                // while the command waits for application launch admission.
                switch authorization {
                case let .currentPolicy(.allowlist, _, .autoAllowedSkill(snapshot)?),
                     let .askFallback(.allowlist, .autoAllowedSkill(snapshot)?):
                    guard snapshot.isCurrent else {
                        return "SYSTEM_RUN_DENIED: gateway skill trust changed; retry on the current gateway"
                    }
                default:
                    break
                }
                return ExecCommandResolution.revalidateApprovalCwdSnapshot(cwd)
                    ? nil
                    : ExecCommandResolution.approvalCwdDriftDeniedMessage
            })
    }
}

extension ExecApprovalPromptRequest {
    init(local context: ExecApprovalEvaluation, cwd: String, sessionKey: String?, nodeId: String?) {
        let login = context.requiresLoginReview
        self.init(
            command: context.displayCommand,
            cwd: login
                ? cwd.replacingOccurrences(of: "\\", with: "\\\\")
                .replacingOccurrences(of: "…[truncated]", with: #"\u{2026}[truncated]"#)
                : cwd,
            host: "node",
            security: context.security.rawValue,
            ask: context.ask.rawValue,
            agentId: context.agentId,
            resolvedPath: context.resolution?.resolvedPath,
            sessionKey: sessionKey,
            allowedDecisions: ExecApprovalPromptRequest.allowedDecisions(
                forAsk: context.ask.rawValue,
                allowAlwaysEligible: context.canPersistAllowAlways),
            warningText: login ? ExecLoginReview.warning : nil,
            nodeId: nodeId ?? String(localized: "This Mac"))
    }
}
