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
            lookupName: request.lookupName,
            agentId: request.agentId,
            approvedRequest: validatedRequest.approvalSource != nil || request.approvalDecision != nil)
        guard !Task.isCancelled else { return self.cancelledResponse() }
        if let reason = context.unavailableReason {
            return self.errorResponse(
                code: "UNAVAILABLE",
                message: reason,
                reason: "approval-read-failed")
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
        if case .requiresPrompt = policy {
            let decisions = ExecApprovalPromptRequest.allowedDecisions(
                forAsk: context.ask.rawValue,
                allowAlwaysEligible: context.canPersistAllowAlways)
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
                    allowedDecisions: decisions),
                timeoutMs: execApprovalsSocketTimeoutMs),
                decisions.contains(decision)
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

    nonisolated static func wrappedExecutables(
        _ command: [String],
        cwd: String,
        env: [String: String]) -> [ExecApprovalExecutableSnapshot]?
    {
        guard let children = self.timedOrLockedChildren(command) else { return nil }
        var snapshots: [ExecApprovalExecutableSnapshot] = []
        for selector in children {
            guard let resolution = ExecCommandResolution.resolve(command: [selector], cwd: cwd, env: env),
                  let snapshot = ExecCommandResolution.approvalExecutable(resolution, check: .content)
            else { return nil }
            snapshots.append(snapshot)
        }
        return snapshots
    }

    private nonisolated static func timedOrLockedChildren(_ command: [String]) -> [String]? {
        var current = command[...]
        var children: [String] = []
        var wrapped = false
        for _ in 0...32 {
            guard let selector = current.first else { return wrapped ? children : [] }
            if current.startIndex > 0 { children.append(selector) }
            let wrapper = ExecCommandToken.basenameLower(selector)
            switch wrapper {
            case "env":
                guard let child = ExecEnvInvocationUnwrapper.unwrapWithMetadata(Array(current))
                else { return wrapped ? children : [] }
                current = current.suffix(child.command.count)
                continue
            case "time", "flock", "timeout":
                wrapped = true
            case "arch", "caffeinate", "nice", "nohup", "sandbox-exec", "script", "stdbuf", "xcrun":
                break
            default:
                return wrapped ? children : []
            }
            current = current.dropFirst()
            while let option = current.first, option.hasPrefix("-"), option != "-" {
                current = current.dropFirst()
                if option == "--" { break }
                if wrapper == "xcrun", option == "--find" || option == "-f" { return wrapped ? children : [] }
                if Self.consumesValue(option, wrapper: wrapper) {
                    current = current.dropFirst()
                }
            }
            if wrapper == "flock" || wrapper == "timeout" || wrapper == "script" {
                current = current.dropFirst()
                if wrapper == "flock", current.first?.hasPrefix("-") == true { return children }
            }
        }
        return nil
    }

    private nonisolated static func consumesValue(_ option: String, wrapper: String) -> Bool {
        switch wrapper {
        case "time":
            option == "--output" || option == "--format" ||
                option.range(of: #"^-[alpqv]*[of]$"#, options: .regularExpression) != nil
        case "flock":
            ["--conflict-exit-code", "--timeout", "--wait", "--start", "--length"].contains(option) ||
                option.range(of: #"^-[eFnsxo]*[Ew]$"#, options: .regularExpression) != nil
        case "timeout":
            option == "--kill-after" || option == "--signal" ||
                option.range(of: #"^-v*[ks]$"#, options: .regularExpression) != nil
        case "nice": ["-n", "--adjustment", "--priority"].contains(option)
        case "arch": option == "-arch"
        case "caffeinate": option == "-t" || option == "-w"
        case "sandbox-exec": ["-f", "-p", "-d"].contains(option)
        case "script": option == "-F" || option == "-t"
        case "stdbuf": ["-i", "--input", "-o", "--output", "-e", "--error"].contains(option)
        default: false
        }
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
