import Foundation

@MainActor
enum ExecHostExecutor {
    static func handle(_ request: ExecHostRequest) async -> ExecHostResponse {
        guard !Task.isCancelled else { return self.cancelledResponse() }
        let validatedRequest: ExecHostValidatedRequest
        switch ExecHostRequestEvaluator.validateRequest(request) {
        case let .success(request):
            validatedRequest = request
        case let .failure(error):
            return self.errorResponse(error)
        }
        guard let approvedCwdSnapshot = ExecCommandResolution.captureApprovalCwdSnapshot(request.cwd)
        else {
            return self.errorResponse(
                code: "UNAVAILABLE",
                message: "Working directory does not exist, is inaccessible, or is not a directory.",
                reason: "cwd-unavailable")
        }

        let effectiveCwd = approvedCwdSnapshot.path
        let context = await ExecApprovalEvaluator.evaluate(
            command: validatedRequest.approvalCommand,
            rawCommand: validatedRequest.evaluationRawCommand,
            displayCommand: validatedRequest.displayCommand,
            cwd: effectiveCwd,
            envOverrides: request.env,
            agentId: request.agentId,
            approvedRequest: validatedRequest.approvalSource != nil || request.approvalDecision != nil)
        guard !Task.isCancelled else { return self.cancelledResponse() }
        if let reason = context.unavailableReason {
            return self.errorResponse(
                code: "UNAVAILABLE",
                message: "SYSTEM_RUN_DENIED: \(reason)",
                reason: "approval-store-unavailable")
        }
        let approvalSource = validatedRequest.approvalSource
        let security = ExecHostRequestEvaluator.effectiveSecurity(
            context: context,
            approvalSource: approvalSource)
        var explicitlyApproved = approvalSource == .autoReview ||
            request.approvalDecision == .allowOnce ||
            request.approvalDecision == .allowAlways
        var persistAllowlist = request.approvalDecision == .allowAlways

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
        case .allow where approvalSource == nil && !explicitlyApproved:
            check = self.currentPolicyCheck(context)
        case .allow, .requiresPrompt:
            check = .content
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
        if case .requiresPrompt = policy {
            guard let decision = await ExecApprovalsPromptPresenter.prompt(
                ExecApprovalPromptRequest(
                    command: context.displayCommand,
                    cwd: effectiveCwd,
                    host: "node",
                    security: context.security.rawValue,
                    ask: context.ask.rawValue,
                    agentId: context.agentId,
                    resolvedPath: context.resolution?.resolvedPath,
                    sessionKey: request.sessionKey,
                    allowedDecisions: ExecApprovalPromptRequest.allowedDecisions(
                        forAsk: context.ask.rawValue,
                        allowAlwaysEligible: context.canPersistAllowAlways)),
                timeoutMs: execApprovalsSocketTimeoutMs)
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
                approvalSource: approvalSource)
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
                profiles: profiles)
        }
        return await self.commandResponse(execution: execution)
    }

    private static func currentPolicyCheck(_ context: ExecApprovalEvaluation) -> ExecApprovalExecutableSnapshot.Check {
        if context.security == .full { return .identity }
        guard context.allowlistAuthorizationSatisfied, context.allowlistResolutions.count == 1,
              context.allowlistResolutions.first?.transparentLaunchers.isEmpty == false
        else { return .content }
        return .allowlistedEnv
    }

    nonisolated static func runApprovedCommand(
        authorization: ExecApprovalAuthorization,
        command: [String],
        cwd: ExecApprovalCwdSnapshot,
        env: [String: String],
        timeout: Double?,
        executableSnapshots: [ExecApprovalExecutableSnapshot] = [],
        profiles: [ExecCommandResolution.SandboxProfile] = []) async -> ShellExecutor.ShellResult
    {
        await ShellExecutor.runDetailed(
            command: command,
            cwd: cwd.path,
            env: env,
            timeout: timeout,
            beforeSpawn: {
                guard !Task.isCancelled else { return "SYSTEM_RUN_CANCELLED: execution cancelled" }
                guard executableSnapshots.allSatisfy({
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
