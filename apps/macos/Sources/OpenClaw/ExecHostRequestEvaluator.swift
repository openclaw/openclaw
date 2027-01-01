import Foundation

struct ExecHostValidatedRequest {
    let command: [String]
    let approvalCommand: [String]
    let displayCommand: String
    let evaluationRawCommand: String?
    let approvalSource: ExecApprovalRequestSource?
    let delayedPolicySnapshot: ExecApprovalPolicySnapshot?

    func matchesExecution(_ resolutions: [ExecCommandResolution]) -> Bool {
        let positions = resolutions.flatMap { $0.transparentLaunchers + [$0] }
        guard positions.count > 1, positions.last?.retainsInvocation == true else { return false }
        var rebound = self.approvalCommand
        for position in positions {
            guard let argv = position.argv, let path = position.resolvedPath else { return false }
            let index = rebound.count - argv.count
            guard rebound.indices.contains(index) else { return false }
            rebound[index] = path
        }
        return rebound.elementsEqual(self.command) { $0.utf8.elementsEqual($1.utf8) }
    }
}

enum ExecHostPolicyDecision {
    case deny(ExecHostError)
    case requiresPrompt(ExecApprovalExecutableSnapshot.Check)
    case allow(ExecApprovalExecutableSnapshot.Check)
}

enum ExecHostRequestEvaluator {
    static func validateRequest(_ request: ExecHostRequest) -> Result<ExecHostValidatedRequest, ExecHostError> {
        func invalid(_ message: String) -> Result<ExecHostValidatedRequest, ExecHostError> {
            .failure(ExecHostError(code: "INVALID_REQUEST", message: message, reason: "invalid"))
        }
        let approvalSource: ExecApprovalRequestSource?
        switch request.approvalSource {
        case nil:
            approvalSource = nil
        case "ask-fallback":
            approvalSource = .askFallback
        case "auto-review":
            approvalSource = .autoReview
        default:
            return invalid("approvalSource invalid")
        }
        if approvalSource != nil, request.approvalDecision != nil {
            return invalid("approvalSource cannot be combined with explicit approval")
        }
        let carriesDelayedAuthority = approvalSource == .autoReview ||
            request.approvalDecision == .allowOnce ||
            request.approvalDecision == .allowAlways
        let delayedPolicySnapshot: ExecApprovalPolicySnapshot?
        if carriesDelayedAuthority {
            guard let policySnapshot = request.policySnapshot else {
                return invalid("delayed approval requires a prepared policy snapshot")
            }
            delayedPolicySnapshot = ExecApprovalPolicySnapshot(portable: policySnapshot)
        } else {
            delayedPolicySnapshot = nil
        }
        let executable = request.command.first ?? ""
        let trimmedExecutable = executable.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedExecutable.isEmpty else {
            return invalid("command required")
        }
        guard executable == trimmedExecutable else {
            return invalid("executable has surrounding whitespace")
        }

        var approvalCommand = request.command
        if let requested = request.requestedExecutables {
            guard !carriesDelayedAuthority, !requested.isEmpty,
                  requested.count <= ExecEnvInvocationUnwrapper.maxWrapperDepth + 1
            else { return invalid("invalid wrapper request") }
            for (index, selector) in requested {
                guard approvalCommand.indices.contains(index), !selector.isEmpty,
                      selector == selector.trimmingCharacters(in: .whitespacesAndNewlines),
                      !selector.utf8.contains(0)
                else { return invalid("invalid executable selector") }
                approvalCommand[index] = selector
            }
            guard !ExecShellWrapperParser.extractForAllowlist(command: approvalCommand, rawCommand: nil).isWrapper
            else { return invalid("expected direct wrapper execution") }
        }
        let validatedCommand = ExecSystemRunCommandValidator.resolve(
            command: request.command,
            rawCommand: request.rawCommand)
        switch validatedCommand {
        case let .ok(resolved):
            return .success(ExecHostValidatedRequest(
                command: request.command,
                approvalCommand: approvalCommand,
                displayCommand: resolved.displayCommand,
                evaluationRawCommand: resolved.evaluationRawCommand,
                approvalSource: approvalSource,
                delayedPolicySnapshot: delayedPolicySnapshot))
        case let .invalid(message):
            return invalid(message)
        }
    }

    static func denialBeforeMatching(
        policy: ExecApprovalPolicySnapshot,
        approvalDecision: ExecApprovalDecision?,
        approvalSource: ExecApprovalRequestSource?) -> ExecHostError?
    {
        let security = self.effectiveSecurity(policy: policy, approvalSource: approvalSource)
        if security == .deny {
            return ExecHostError(
                code: "UNAVAILABLE",
                message: "SYSTEM_RUN_DISABLED: security=deny",
                reason: "security=deny")
        }

        if approvalDecision == .deny {
            return ExecHostError(code: "UNAVAILABLE", message: "SYSTEM_RUN_DENIED: user denied", reason: "user-denied")
        }

        if approvalDecision == .allowAlways, !policy.allowAlways {
            return ExecHostError(
                code: "UNAVAILABLE",
                message: "SYSTEM_RUN_DENIED: allow-always is disabled by host policy",
                reason: "allow-always-disabled")
        }

        if approvalSource == .autoReview, policy.ask == .always {
            return ExecHostError(
                code: "UNAVAILABLE",
                message: "SYSTEM_RUN_DENIED: auto-review cannot bypass ask=always",
                reason: "ask=always")
        }

        return nil
    }

    static func evaluate(
        context: ExecApprovalEvaluation,
        approvalDecision: ExecApprovalDecision?,
        approvalSource: ExecApprovalRequestSource? = nil,
        wrapperRequest: ExecHostValidatedRequest? = nil) -> ExecHostPolicyDecision
    {
        if let error = self.denialBeforeMatching(
            policy: context.policySnapshot,
            approvalDecision: approvalDecision,
            approvalSource: approvalSource)
        {
            return .deny(error)
        }
        if approvalDecision == .allowAlways, context.loginOperation?.readsTerminal == true {
            return .deny(ExecHostError(
                code: "UNAVAILABLE",
                message: "SYSTEM_RUN_DENIED: choose Allow once for a console that reads terminal input.",
                reason: "allow-always-disabled"))
        }
        let security = self.effectiveSecurity(policy: context.policySnapshot, approvalSource: approvalSource)
        if let wrapperRequest,
           context.boundCommand == nil || !wrapperRequest.matchesExecution(context.allowlistResolutions)
        {
            return .deny(ExecHostError(
                code: "UNAVAILABLE",
                message: "SYSTEM_RUN_DENIED: command paths differ. Check the node and app search paths.",
                reason: "execution-plan-miss"))
        }
        let approvedByAsk = approvalDecision != nil || approvalSource == .autoReview
        let requiresPrompt = approvalSource == nil && ExecApprovalHelpers.requiresAsk(
            ask: context.ask,
            security: security,
            allowlistMatch: context.allowlistMatch,
            skillAllow: context.skillAllow) && approvalDecision == nil
        let protectedEnv = context.allowlistResolutions.count == 1 &&
            context.allowlistResolutions.first?.transparentLaunchers.isEmpty == false
        let check: ExecApprovalExecutableSnapshot.Check = protectedEnv ? .protectedEnv : .content
        if requiresPrompt {
            return .requiresPrompt(check)
        }

        if security == .allowlist,
           !context.allowlistAuthorizationSatisfied,
           !context.skillAllow,
           !approvedByAsk
        {
            let code = context.allowlistResolutions.last?.retainsInvocation == true ? "ALLOWLIST_MISS" : "UNAVAILABLE"
            return .deny(ExecHostError(
                code: code,
                message: "SYSTEM_RUN_DENIED: allowlist miss",
                reason: "allowlist-miss"))
        }

        if security == .full, approvalSource == nil, approvalDecision == nil {
            return .allow(.identity)
        }
        return .allow(check)
    }

    static func effectiveSecurity(
        policy: ExecApprovalPolicySnapshot,
        approvalSource: ExecApprovalRequestSource?) -> ExecSecurity
    {
        approvalSource == .askFallback
            ? ExecSecurity.narrower(policy.security, policy.askFallback)
            : policy.security
    }
}
