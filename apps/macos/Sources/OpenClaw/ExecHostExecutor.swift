import Foundation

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
        guard let approvedCwdSnapshot = ExecCommandResolution.captureApprovalCwdSnapshot(request.cwd),
              request.reviewedFiles?.matches(approvedCwdSnapshot) != false
        else {
            return self.errorResponse(
                code: "UNAVAILABLE",
                message: request.reviewedFiles == nil
                    ? self.unavailableCwd
                    : ExecCommandResolution.approvalCwdDriftDeniedMessage,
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
            approvedRequest: validatedRequest.approvalSource != nil || request.approvalDecision != nil,
            requireNodeAllowlist: request.requireNodeAllowlist == true)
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
        let captured = ExecCommandResolution.captureApprovalExecutables(
            context.allowlistResolutions + [ExecCommandResolution.resolve(
                command: validatedRequest.command, cwd: effectiveCwd, env: context.env)].compactMap(\.self),
            check: check)
        if captured.isEmpty, context.allowlistResolutions.contains(where: \.retainsInvocation) {
            return self.errorResponse(
                code: "UNAVAILABLE",
                message: "SYSTEM_RUN_DENIED: cannot verify the selected command. " +
                    "Check program paths and execute permission. Approval requires read access " +
                    "to the programs and any sandbox profile file.",
                reason: "approval-required")
        }
        let needsPrompt = if case .requiresPrompt = policy {
            true
        } else {
            false
        }
        if request.requireNodeAllowlist == true, needsPrompt || explicitlyApproved {
            return self.errorResponse(
                code: "UNAVAILABLE",
                message: "SYSTEM_RUN_DENIED: allowlist miss",
                reason: "allowlist-miss")
        }
        let reusable = !needsPrompt && security == .allowlist && !explicitlyApproved && context
            .authorizationBasis != nil
        let useLocalBinding = reusable && wrapperRequest == nil
        guard let executionCommand = useLocalBinding ? context.boundCommand : validatedRequest.command else {
            return self.errorResponse(
                code: "UNAVAILABLE",
                message: "SYSTEM_RUN_DENIED: reusable approval could not bind executable",
                reason: "allowlist-unbound")
        }
        let requireReview = reusable || explicitlyApproved || approvalSource != nil
        let wrapped = await self.wrappedExecutables(
            validatedRequest.command,
            cwd: effectiveCwd,
            env: context.env,
            reviewed: request.reviewedFiles,
            requireReview: requireReview,
            check: check)
        guard !Task.isCancelled else { return self.cancelledResponse() }
        guard let wrapped else {
            return self.unverifiedProgramResponse(missingReview: requireReview && request.reviewedFiles == nil)
        }
        let executableSnapshots = wrapped + captured
        if needsPrompt {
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

    private static let unavailableCwd = "Working directory does not exist, is inaccessible, or is not a directory."

    private static func unverifiedProgramResponse(missingReview: Bool) -> ExecHostResponse {
        if missingReview {
            return self.errorResponse(
                code: "UNAVAILABLE",
                message: "SYSTEM_RUN_DENIED: cannot verify the reviewed command. " +
                    "If the node cannot provide file identities, update it before preparing the command again.",
                reason: "allowlist-unbound")
        }
        return self.errorResponse(
            code: "UNAVAILABLE",
            message: "SYSTEM_RUN_DENIED: cannot verify the reviewed command. " +
                "The program or script may have changed. Prepare and review the command again.",
            reason: "allowlist-unbound")
    }

    @concurrent
    nonisolated static func wrappedExecutables(
        _ command: [String],
        cwd: String,
        env: [String: String],
        reviewed: ExecReviewedFiles? = nil,
        requireReview: Bool = false,
        check: ExecApprovalExecutableSnapshot.Check = .content) async -> [ExecApprovalExecutableSnapshot]?
    {
        guard !command.isEmpty, let indices = self.wrappedProgramIndices(command) else { return nil }
        var evidence = (reviewed?.executables ?? [])[...]
        var snapshots: [ExecApprovalExecutableSnapshot] = []
        let program = indices.last ?? 0
        let arguments = command.dropFirst(program + 1)
        let name = ExecCommandToken.basenameLower(command[program])
        var selected = indices.map { ($0, command[$0]) }
        if selected.isEmpty, !evidence.isEmpty { selected.append((0, command[0])) }
        if requireReview || reviewed != nil {
            if name == "cat", reviewed == nil,
               arguments.contains(where: { !$0.hasPrefix("/") && !$0.hasPrefix("-") }) { return nil }
            let operand = ExecInlineCommandParser.reviewedOperand(Array(command[program...]))
            if let index = operand.script, reviewed?.script?.argvIndex != program + index { return nil }
            selected += Self.payloadPrograms(operand.command).map { (program, $0) }
        }
        if let script = reviewed?.script {
            guard arguments.indices.contains(script.argvIndex) else { return nil }
            let operand = Self.programOperand(arguments, at: script.argvIndex, name: name)
            guard let snapshot = ExecCommandResolution.approvalScript(operand, cwd: cwd),
                  script.matches(snapshot)
            else { return nil }
            snapshots.append(snapshot)
        }
        for (index, token) in selected {
            guard !Task.isCancelled,
                  let resolution = ExecCommandResolution.resolve(command: [token], cwd: cwd, env: env),
                  let path = resolution.resolvedPath, resolution.resolvedRealPath != nil
            else { return nil }
            let installed = ["/bin", "/usr/bin", "/sbin", "/usr/sbin"]
                .contains((path as NSString).deletingLastPathComponent)
            let match = installed ? nil : evidence.popFirst()
            if !installed, requireReview || reviewed != nil, match?.argvIndex != index { return nil }
            let verification: ExecApprovalExecutableSnapshot.Check = if reviewed == nil {
                check
            } else if check == .protectedEnv || check == .identity, match != nil,
                      index == program, indices.count == 2, snapshots.last?.path == "/usr/bin/env",
                      ExecEnvInvocationUnwrapper.unwrapWithMetadata(command)?.usesModifiers == false
            {
                .protectedEnv
            } else {
                installed && match != nil ? .reviewed : .content
            }
            guard let snapshot = ExecCommandResolution.approvalExecutable(resolution, check: verification)
            else { return nil }
            if let match, !match.matches(snapshot) { return nil }
            snapshots.append(snapshot)
        }
        return evidence.isEmpty ? snapshots : nil
    }

    private nonisolated static func programOperand(
        _ arguments: ArraySlice<String>,
        at index: Int,
        name: String) -> String
    {
        let token = arguments[index]
        let option: String
        switch name {
        case "pwsh", "pwsh.exe", "powershell", "powershell.exe":
            return token.replacingOccurrences(of: "\\", with: "/")
        case "sed", "gsed": option = #"(?:-[EHabnrsuz]*f|--file)"#
        case "awk", "gawk", "mawk", "nawk": option = #"(?:-[fEi]|--(?:file|exec|include))"#
        case _ where name.wholeMatch(of: #/php(?:[0-9]+(?:\.[0-9]+)?)?/#) != nil:
            option = #"(?:-[nqCHlsw]*f=?|--file)"#
        default: return token
        }
        if index > arguments.startIndex,
           arguments[index - 1].range(of: "^\(option)$", options: .regularExpression) != nil { return token }
        let delimiter = token.hasPrefix("--") ? "=" : ""
        guard let range = token.range(of: "^\(option)\(delimiter)", options: .regularExpression) else { return token }
        return String(token[range.upperBound...])
    }

    private nonisolated static func payloadPrograms(_ payload: String?, depth: Int = 0) -> [String] {
        guard depth < ExecEnvInvocationUnwrapper.maxWrapperDepth,
              let payload,
              let segments = ExecCommandResolution.literalCommands(payload)
        else { return [] }
        return segments.flatMap { segment -> [String] in
            guard let indices = Self.wrappedProgramIndices(segment, nested: true),
                  let program = indices.last else { return [] }
            let selected = indices.map { segment[$0] }.filter { $0.contains("/") }
            let inner = ExecInlineCommandParser.reviewedOperand(Array(segment[program...]))
            return selected + Self.payloadPrograms(inner.command, depth: depth + 1)
        }
    }

    private nonisolated static func wrappedProgramIndices(_ command: [String], nested: Bool = false) -> [Int]? {
        var current = command[...]
        var indices: [Int] = []
        var wrapped = nested
        for _ in 0...32 {
            guard let selector = current.first else { return wrapped ? indices : [] }
            let wrapper = ExecCommandToken.basenameLower(selector)
            let modifier = nested && indices.isEmpty && ["exec", "command", "builtin"].contains(selector)
            if !modifier { indices.append(current.startIndex) }
            switch wrapper {
            case _ where modifier:
                break
            case "env":
                guard let child = ExecEnvInvocationUnwrapper.unwrapWithMetadata(
                    Array(current),
                    inspectingDispatch: true)
                else { return wrapped ? nil : [] }
                wrapped = true
                current = current.suffix(child.command.count)
                continue
            case "time", "flock", "timeout":
                wrapped = true
            case "sandbox-exec":
                var profile: String?
                guard let offset = ExecCommandResolution.childIndex(
                    in: Array(current), direct: true, profile: &profile) else { return nil }
                current = current.dropFirst(offset)
                continue
            case "arch", "caffeinate", "nice", "nohup", "script", "stdbuf", "xcrun":
                break
            default:
                return wrapped || indices.count > 1 ? indices : []
            }
            current = current.dropFirst()
            while let option = current.first, option.hasPrefix("-"), option != "-" {
                current = current.dropFirst()
                if option == "--" { break }
                if modifier, wrapper == "command", option.contains("v") || option.contains("V") { return [] }
                if wrapper == "xcrun", option == "--find" || option == "-f" { return wrapped ? indices : [] }
                if Self.consumesValue(option, wrapper: wrapper) {
                    current = current.dropFirst()
                }
            }
            if wrapper == "flock" || wrapper == "timeout" || wrapper == "script" {
                current = current.dropFirst()
                if wrapper == "flock", current.first?.hasPrefix("-") == true { return indices }
            }
        }
        return nil
    }

    private nonisolated static func consumesValue(_ option: String, wrapper: String) -> Bool {
        switch wrapper {
        case "exec": option.range(of: #"^-[cl]*a$"#, options: .regularExpression) != nil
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
        case "xcrun": ["--sdk", "--toolchain", "-sdk", "-toolchain"].contains(option)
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
