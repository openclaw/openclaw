import Foundation
import OpenClawKit

struct ExecApprovalEvaluation {
    let displayCommand: String
    let agentId: String?
    let security: ExecSecurity
    let ask: ExecAsk
    let askFallback: ExecSecurity
    let env: [String: String]
    let resolution: ExecCommandResolution?
    let allowlistResolutions: [ExecCommandResolution]
    let boundCommand: [String]?
    let allowAlwaysPatterns: [ExecAllowAlwaysPattern]
    let allowlistMatches: [ExecAllowlistEntry]
    let allowlistAuthorizationSatisfied: Bool
    let allowlistMatch: ExecAllowlistEntry?
    let skillTrust: SkillBinsCache.Snapshot?
    let policySnapshot: ExecApprovalPolicySnapshot
    var unavailableReason: String?

    var skillAllow: Bool {
        self.boundCommand != nil && ExecApprovalEvaluator.isSkillAutoAllowed(
            self.allowlistResolutions,
            trustedBinsByName: self.skillTrust?.trustByName ?? [:])
    }

    var canPersistAllowAlways: Bool {
        self.policySnapshot.allowAlways && self.security == .allowlist
            && self.boundCommand != nil && !self.allowAlwaysPatterns.isEmpty
    }

    var authorizationBasis: ExecApprovalAuthorization.Basis? {
        if self.allowlistAuthorizationSatisfied {
            return .allowlistEntries
        }
        if self.skillAllow, let skillTrust = self.skillTrust {
            return .autoAllowedSkill(skillTrust)
        }
        return nil
    }
}

enum ExecApprovalRequestSource: Sendable, Equatable {
    case askFallback
    case autoReview
}

struct ExecApprovalPolicySnapshot: Sendable, Equatable {
    struct AllowlistRule: Sendable, Hashable {
        let match: ExecAllowlistEntryMatchKey
        let source: String?
    }

    let security: ExecSecurity
    let ask: ExecAsk
    let askFallback: ExecSecurity
    let autoAllowSkills: Bool
    let allowAlways: Bool
    let allowlistRules: Set<AllowlistRule>

    init(
        security: ExecSecurity,
        ask: ExecAsk,
        askFallback: ExecSecurity,
        autoAllowSkills: Bool,
        allowAlways: Bool = true,
        allowlist: [ExecAllowlistEntry])
    {
        self.security = security
        self.ask = ask
        self.askFallback = askFallback
        self.autoAllowSkills = autoAllowSkills
        self.allowAlways = allowAlways
        self.allowlistRules = Set(allowlist.map { entry in
            AllowlistRule(
                match: ExecApprovalsStore.allowlistEntryMatchKey(entry),
                source: entry.source == "allow-always" ? "allow-always" : nil)
        })
    }

    init(resolved approvals: ExecApprovalsResolved) {
        self.init(
            security: approvals.agent.security,
            ask: approvals.agent.ask,
            askFallback: approvals.agent.askFallback,
            autoAllowSkills: approvals.agent.autoAllowSkills,
            allowAlways: approvals.agent.allowAlways ?? true,
            allowlist: approvals.allowlist)
    }

    init(portable: OpenClawSystemRunApprovalPolicySnapshot) {
        self.init(
            security: portable.security,
            ask: portable.ask,
            askFallback: portable.askFallback,
            autoAllowSkills: portable.autoAllowSkills,
            allowAlways: portable.allowAlways ?? true,
            allowlist: portable.allowlistRules.map { rule in
                ExecAllowlistEntry(
                    pattern: rule.pattern,
                    source: rule.source?.rawValue,
                    argPattern: rule.argPattern)
            })
    }
}

enum ExecApprovalAuthorization: Sendable {
    enum Basis: Sendable {
        case allowlistEntries
        case autoAllowedSkill(SkillBinsCache.Snapshot)
    }

    case currentPolicy(evaluatedSecurity: ExecSecurity, evaluatedAsk: ExecAsk, basis: Basis?)
    case askFallback(evaluatedSecurity: ExecSecurity, basis: Basis?)
    case autoReview(
        evaluatedSecurity: ExecSecurity,
        policySnapshot: ExecApprovalPolicySnapshot)
    case explicitOnce(
        evaluatedSecurity: ExecSecurity,
        policySnapshot: ExecApprovalPolicySnapshot)
    case explicitAlways(
        evaluatedSecurity: ExecSecurity,
        policySnapshot: ExecApprovalPolicySnapshot,
        grants: [ExecAllowlistUse])
}

struct ExecApprovalExecutionCommit: Sendable {
    let agentId: String?
    let command: String
    let authorization: ExecApprovalAuthorization
    let uses: [ExecAllowlistUse]

    static func build(
        context: ExecApprovalEvaluation,
        effectiveSecurity: ExecSecurity,
        approvalSource: ExecApprovalRequestSource?,
        explicitlyApproved: Bool,
        persistAllowlist: Bool,
        delayedPolicySnapshot: ExecApprovalPolicySnapshot? = nil) -> ExecApprovalExecutionCommit
    {
        let basis = effectiveSecurity == .allowlist ? context.authorizationBasis : nil
        let uses: [ExecAllowlistUse] = if case .allowlistEntries? = basis {
            self.allowlistUses(context: context)
        } else {
            []
        }
        let grants = persistAllowlist ? self.allowAlwaysGrants(context: context) : []
        // Forwarded decisions were evaluated before the Mac rebuilt its context.
        // Local prompt decisions have no override and bind to this evaluation.
        let policySnapshot = delayedPolicySnapshot ?? context.policySnapshot
        let authorization: ExecApprovalAuthorization = if approvalSource == .askFallback {
            .askFallback(evaluatedSecurity: effectiveSecurity, basis: basis)
        } else if approvalSource == .autoReview {
            .autoReview(
                evaluatedSecurity: effectiveSecurity,
                policySnapshot: policySnapshot)
        } else if explicitlyApproved {
            if grants.isEmpty {
                .explicitOnce(
                    evaluatedSecurity: effectiveSecurity,
                    policySnapshot: policySnapshot)
            } else {
                .explicitAlways(
                    evaluatedSecurity: effectiveSecurity,
                    policySnapshot: policySnapshot,
                    grants: grants)
            }
        } else {
            .currentPolicy(
                evaluatedSecurity: effectiveSecurity,
                evaluatedAsk: context.ask,
                basis: basis)
        }
        return ExecApprovalExecutionCommit(
            agentId: context.agentId,
            command: context.displayCommand,
            authorization: authorization,
            uses: uses)
    }

    private static func allowlistUses(context: ExecApprovalEvaluation) -> [ExecAllowlistUse] {
        var seenEntries = Set<ExecAllowlistEntryMatchKey>()
        var uses: [ExecAllowlistUse] = []
        for (idx, match) in context.allowlistMatches.enumerated() {
            if !seenEntries.insert(ExecApprovalsStore.allowlistEntryMatchKey(match)).inserted {
                continue
            }
            let resolvedPath = idx < context.allowlistResolutions.count
                ? context.allowlistResolutions[idx].resolvedRealPath ??
                context.allowlistResolutions[idx].resolvedPath
                : nil
            uses.append(ExecAllowlistUse(match: match, resolvedPath: resolvedPath))
        }
        return uses
    }

    private static func allowAlwaysGrants(context: ExecApprovalEvaluation) -> [ExecAllowlistUse] {
        guard context.canPersistAllowAlways else { return [] }
        var seenPatterns = Set<ExecAllowAlwaysPattern>()
        return context.allowAlwaysPatterns.compactMap { candidate in
            guard seenPatterns.insert(candidate).inserted else { return nil }
            return ExecAllowlistUse(
                match: ExecAllowlistEntry(
                    pattern: candidate.pattern,
                    source: "allow-always",
                    argPattern: candidate.argPattern),
                resolvedPath: candidate.pattern)
        }
    }
}

enum ExecApprovalEvaluator {
    /// Discover once per app lifetime; relaunch after changing tool installation folders.
    private static let searchPaths = Task { await CommandResolver.preferredPathsAsync() }

    static func evaluate(
        command: [String],
        rawCommand: String?,
        displayCommand: String? = nil,
        cwd: String?,
        envOverrides: [String: String]?,
        lookupName: String? = nil,
        agentId: String?,
        approvedRequest: Bool = false,
        requireNodeAllowlist: Bool = false,
        skillBinsCache: SkillBinsCache = .shared) async -> ExecApprovalEvaluation
    {
        let searchPaths = await self.searchPaths.value
        let effectiveCwd = ExecCommandResolution.canonicalApprovalCwd(cwd)
        let trimmedAgent = agentId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedAgentId = (trimmedAgent?.isEmpty == false) ? trimmedAgent : nil
        let approvals = await ExecApprovalsStore.resolve(agentId: normalizedAgentId)
        let security = requireNodeAllowlist
            ? ExecSecurity.narrower(approvals.agent.security, .allowlist)
            : approvals.agent.security
        let ask = approvals.agent.ask
        let shellWrapper = ExecShellWrapperParser.extract(command: command, rawCommand: rawCommand).isWrapper
        let env = HostEnvSanitizer.sanitize(
            searchPaths: searchPaths,
            overrides: envOverrides,
            shellWrapper: shellWrapper)
        let effectiveDisplayCommand = displayCommand ??
            ExecCommandFormatter.displayString(for: command, rawCommand: rawCommand)
        let allowlistRawCommand = ExecSystemRunCommandValidator.allowlistEvaluationRawCommand(
            command: command,
            rawCommand: rawCommand)
        let allowlistResolutions = ExecCommandResolution.resolveForAllowlist(
            command: command,
            rawCommand: allowlistRawCommand,
            cwd: effectiveCwd,
            env: env,
            bindProfiles: security == .allowlist || ask != .off || approvedRequest)
        let boundCommand = ExecCommandResolution.bindForAllowlistExecution(
            command: command,
            rawCommand: allowlistRawCommand,
            resolutions: allowlistResolutions)
        let allowAlwaysPatterns = ExecCommandResolution.resolveAllowAlwaysPatterns(
            command: command,
            cwd: effectiveCwd,
            env: env,
            rawCommand: allowlistRawCommand,
            selection: (allowlistResolutions, boundCommand))
        let (allowlistMatches, lookup) = self.matchAllowlist(
            entries: approvals.allowlist,
            resolutions: allowlistResolutions,
            boundCommand: boundCommand,
            lookupName: lookupName,
            env: env)
        // Reusable trust must be executable as the same canonical path we
        // matched. Unbindable shell plans are misses so on-miss can still ask.
        let allowlistAuthorizationSatisfied =
            boundCommand != nil &&
            !allowlistResolutions.isEmpty &&
            allowlistMatches.count == allowlistResolutions.count
        let allowlistSatisfied = security == .allowlist && allowlistAuthorizationSatisfied

        let skillTrust: SkillBinsCache.Snapshot? = if approvals.agent.autoAllowSkills, !allowlistResolutions.isEmpty {
            await skillBinsCache.current()
        } else {
            nil
        }

        return ExecApprovalEvaluation(
            displayCommand: effectiveDisplayCommand,
            agentId: normalizedAgentId,
            security: security,
            ask: ask,
            askFallback: approvals.agent.askFallback,
            env: env,
            resolution: allowlistResolutions.first,
            allowlistResolutions: lookup.map { [$0] } ?? allowlistResolutions,
            boundCommand: boundCommand,
            allowAlwaysPatterns: allowAlwaysPatterns,
            allowlistMatches: allowlistMatches,
            allowlistAuthorizationSatisfied: allowlistAuthorizationSatisfied,
            allowlistMatch: allowlistSatisfied ? allowlistMatches.first : nil,
            skillTrust: skillTrust,
            policySnapshot: ExecApprovalPolicySnapshot(resolved: approvals),
            unavailableReason: approvals.unavailableReason)
    }

    static func matchAllowlist(
        entries: [ExecAllowlistEntry],
        resolutions: [ExecCommandResolution],
        boundCommand: [String]?,
        lookupName: String?,
        env: [String: String]) -> (matches: [ExecAllowlistEntry], lookup: ExecCommandResolution?)
    {
        let matches = ExecAllowlistMatcher.matchAll(entries: entries, resolutions: resolutions)
        guard matches.isEmpty, let lookupName, let boundCommand,
              resolutions.count == 1, let pinned = resolutions.first,
              pinned.rawExecutable.hasPrefix("/"), pinned.executableName == lookupName,
              !ExecApprovalHelpers.patternHasPathSelector(lookupName),
              let lookup = ExecCommandResolution.resolve(
                  command: [lookupName] + boundCommand.dropFirst(), cwd: pinned.cwd, env: env),
              lookup.rawExecutable == lookupName,
              lookup.resolvedPath == pinned.rawExecutable,
              ExecCommandResolution.bindForAllowlistExecution(
                  command: lookup.argv ?? [], rawCommand: nil, resolutions: [lookup]) == boundCommand
        else { return (matches, nil) }
        guard let entry = ExecAllowlistMatcher.match(entries: entries, resolution: lookup),
              entry.source != "allow-always"
        else { return ([], lookup) }
        return ([entry], lookup)
    }

    static func isSkillAutoAllowed(
        _ resolutions: [ExecCommandResolution],
        trustedBinsByName: [String: Set<String>]) -> Bool
    {
        guard !resolutions.isEmpty, !trustedBinsByName.isEmpty else { return false }
        return resolutions.allSatisfy { resolution in
            guard !ExecApprovalHelpers.patternHasPathSelector(resolution.rawExecutable) else { return false }
            guard !ExecCommandResolution.isUnsafeReusableExecutionTarget(resolution) else { return false }
            guard let executableName = SkillBinsCache.normalizeSkillBinName(resolution.executableName),
                  let resolvedPath = SkillBinsCache.normalizeResolvedPath(
                      resolution.resolvedRealPath ?? resolution.resolvedPath)
            else {
                return false
            }
            return trustedBinsByName[executableName]?.contains(resolvedPath) == true
        }
    }
}
