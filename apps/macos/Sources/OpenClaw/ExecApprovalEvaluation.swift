import CryptoKit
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
    var loginOperation: String?
    var requiresLoginReview = false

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

enum ExecLoginApproval {
    static let prefix = "=command:login:v1:"

    private static func shell(_ argv: [String], selected: String?) -> [String]? {
        func isShell(_ path: String) -> Bool {
            ExecShellMultiplexer.posixShellNames.contains(ExecShellMultiplexer.normalizedExecutable(path))
        }
        guard let launcher = argv.first else { return nil }
        if isShell(launcher) { return argv }
        guard let selected, isShell(selected) else { return nil }
        return [selected] + argv.dropFirst()
    }

    static func applies(to command: [String], selected: ExecCommandResolution? = nil) -> Bool {
        let invocation = selected?.argv ?? ExecEnvInvocationUnwrapper.unwrapDispatchWrappersForResolution(command)
        guard let shell = self.shell(invocation, selected: selected?.resolvedRealPath) else { return false }
        return ExecInlineCommandParser.posixLoginStartup(
            shell, flags: ExecShellWrapperParser.posixInlineFlags).applies
    }

    static func launchers(
        command: [String],
        cwd: String,
        env: [String: String],
        depth: Int = 0) -> [ExecCommandResolution]?
    {
        let outer = self.resolveLaunchers(command: command, cwd: cwd, env: env)
        if self.applies(to: command, selected: outer.last) {
            guard let shell = outer.last?.argv else { return [] }
            if let script = ExecCommandResolution.literalShellScriptArgv(shell, allowDispatch: depth > 0) {
                let inner = self.resolveLaunchers(command: script, cwd: cwd, env: env)
                return inner.isEmpty ? [] : outer + inner
            }
            guard depth == 0 else { return outer }
            guard let payload = self.payloadLaunchers(shell, cwd: cwd, env: env) else { return [] }
            return outer + payload
        }
        let shell = ExecShellWrapperParser.extractForAllowlist(command: command, rawCommand: nil)
        let nested = ExecCommandResolution.allowlistCommands(command: command, shell: shell)
        for step in nested where step != command {
            guard depth < ExecEnvInvocationUnwrapper.maxWrapperDepth else { return [] }
            let words = ExecCommandResolution.unwrappingShellDispatch(step)
            guard let target = self.launchers(command: words, cwd: cwd, env: env, depth: depth + 1)
            else { continue }
            guard nested.count == 1, !target.isEmpty else { return [] }
            guard !outer.isEmpty else { return [] }
            guard depth == 0, let login = target.last?.argv,
                  self.applies(to: login, selected: target.last) else { return outer + target }
            guard let payload = self.payloadLaunchers(login, cwd: cwd, env: env) else { return [] }
            return outer + payload + target
        }
        return nil
    }

    private static func payloadLaunchers(
        _ login: [String],
        cwd: String,
        env: [String: String],
        depth: Int = 0) -> [ExecCommandResolution]?
    {
        guard depth < ExecEnvInvocationUnwrapper.maxWrapperDepth else { return nil }
        var payload: [ExecCommandResolution] = []
        var changedDirectory = false
        for words in ExecCommandResolution.loginPayloadCommands(login) {
            if let command = words.first, ["cd", "chdir", "popd", "pushd"].contains(command) {
                changedDirectory = true
            }
            let executables = self.resolveLaunchers(command: words, cwd: cwd, env: env)
            guard let target = executables.last?.argv else { return nil }
            let start = payload.count
            if self.applies(to: target, selected: executables.last) {
                guard let inner = self.payloadLaunchers(target, cwd: cwd, env: env, depth: depth + 1)
                else { return nil }
                payload.append(contentsOf: inner)
            }
            payload.append(contentsOf: executables.filter { $0.resolvedPath != nil })
            if changedDirectory {
                let step = Array(payload.dropFirst(start))
                guard let scripts = self.localScripts(step) else { return nil }
                for script in scripts {
                    guard let argv = step[script.launcher].argv,
                          (argv[script.argument] as NSString).isAbsolutePath else { return nil }
                }
            }
        }
        return payload
    }

    private static func resolveLaunchers(
        command: [String],
        cwd: String,
        env: [String: String]) -> [ExecCommandResolution]
    {
        ExecCommandResolution.resolveCommands([command], mode: .login, cwd: cwd, env: env)
    }

    private static func writable(_ path: String) -> Bool {
        let manager = FileManager.default
        let owner = try? manager.attributesOfItem(atPath: path)[.ownerAccountID] as? NSNumber
        return manager.isWritableFile(atPath: path) || owner?.uint32Value == getuid()
    }

    private static func fileDigest(_ url: URL) -> String? {
        guard !Task.isCancelled else { return nil }
        let descriptor = open(url.path, O_RDONLY | O_CLOEXEC | O_NONBLOCK | O_NOFOLLOW)
        guard descriptor >= 0 else { return nil }
        defer { close(descriptor) }
        var status = stat()
        guard fstat(descriptor, &status) == 0, status.st_mode & S_IFMT == S_IFREG else { return nil }
        var digest = SHA256()
        var buffer = [UInt8](repeating: 0, count: 64 * 1024)
        while !Task.isCancelled {
            let count = read(descriptor, &buffer, buffer.count)
            if count < 0 {
                if errno == EINTR { continue }
                return nil
            }
            if count == 0 {
                return digest.finalize().map { String(format: "%02x", $0) }.joined()
            }
            buffer.withUnsafeBytes { bytes in
                digest.update(bufferPointer: UnsafeRawBufferPointer(rebasing: bytes.prefix(count)))
            }
        }
        return nil
    }

    private static func localScripts(_ launchers: [ExecCommandResolution]) -> [ExecHostLoginScript]? {
        var scripts: [ExecHostLoginScript] = []
        for (index, launcher) in launchers.enumerated() {
            guard let argv = launcher.argv, let selected = launcher.resolvedRealPath else { return nil }
            if let shell = self.shell(argv, selected: selected) {
                if let script = ExecInlineCommandParser.posixLoginStartup(
                    shell, flags: ExecShellWrapperParser.posixInlineFlags).script
                {
                    guard let argument = argv.dropFirst().firstIndex(of: script) else { return nil }
                    scripts.append(ExecHostLoginScript(
                        position: launchers.count + scripts.count, launcher: index, argument: argument))
                }
                continue
            }
            let name = ExecCommandToken.basenameLower(selected).replacingOccurrences(
                of: #"-?\d+(?:\.\d+)*t?$"#, with: "", options: .regularExpression)
            let python = name == "python" || name == "pypy"
            guard python || ["node", "nodejs", "perl", "ruby", "php", "lua", "luajit", "julia", "jshell"]
                .contains(name)
            else {
                if ExecCommandResolution.isInterpreterLikePersistentGrantTarget(launcher) { return nil }
                continue
            }
            var argument = 1
            if python {
                while argv.indices.contains(argument), argv[argument] == "-u" {
                    argument += 1
                }
                if argv.indices.contains(argument), argv[argument] == "-c" { continue }
            }
            guard argv.indices.contains(argument), !argv[argument].hasPrefix("-"),
                  name != "jshell" || argument + 1 == argv.count else { return nil }
            scripts.append(ExecHostLoginScript(
                position: launchers.count + scripts.count, launcher: index, argument: argument))
        }
        return scripts
    }

    static func operation(
        command: [String],
        launchers: [ExecCommandResolution],
        directory: ExecApprovalCwdSnapshot?,
        env: [String: String]?,
        agentId: String?,
        nodeId: String?,
        loginScripts: [ExecHostLoginScript]? = nil) -> String?
    {
        guard !launchers.isEmpty, let directory else { return nil }
        let cwd = directory.path
        var identities: [[Any]] = []
        for launcher in launchers {
            guard let path = launcher.resolvedPath, let real = launcher.resolvedRealPath,
                  FileManager.default.isExecutableFile(atPath: real) else { return nil }
            let url = URL(fileURLWithPath: real)
            var hash: Any = NSNull()
            if self.writable(real) || self.writable(url.deletingLastPathComponent().path) {
                guard let digest = self.fileDigest(url) else { return nil }
                hash = digest
            }
            var identity: [Any] = [path, real, hash]
            if let profile = launcher.sandboxProfile {
                guard profile.binding != nil, let argv = launcher.argv else { return nil }
                identity.append(launcher.approvalPattern(argv: argv, cwd: cwd))
            }
            identities.append(identity)
        }
        func scriptIdentity(_ script: String) -> [Any]? {
            let path = (script as NSString).isAbsolutePath ? script : (cwd as NSString).appendingPathComponent(script)
            guard let real = ExecCommandResolution.existingApprovalPath(path),
                  let hash = self.fileDigest(URL(fileURLWithPath: real)) else { return nil }
            return [NSNull(), real, hash]
        }
        var supplied = loginScripts
        if supplied?.count == 1, let last = launchers.last, let argv = last.argv,
           let shell = self.shell(argv, selected: last.resolvedRealPath),
           ExecInlineCommandParser.posixLoginStartup(shell, flags: ExecShellWrapperParser.posixInlineFlags)
               .script != nil
        {
            supplied = nil
        }
        guard let scripts = supplied?.isEmpty == false ? supplied : self.localScripts(launchers) else { return nil }
        var previous = 0
        for script in scripts {
            guard launchers.indices.contains(script.launcher),
                  let argv = launchers[script.launcher].argv,
                  script.argument > 0, argv.indices.contains(script.argument),
                  let identity = scriptIdentity(argv[script.argument]) else { return nil }
            var position = script.position
            if scripts.count == 1, script.launcher == launchers.count - 1,
               self.shell(argv, selected: launchers[script.launcher].resolvedRealPath) != nil
            {
                let outer = ExecEnvInvocationUnwrapper.unwrapDispatchWrappersForResolution(command)
                guard let index = launchers.firstIndex(where: { $0.argv == outer }) else { return nil }
                position = index + 1
                if launchers.dropFirst(position).dropLast()
                    .contains(where: { self.applies(to: $0.argv ?? [], selected: $0) })
                {
                    let interpreter = identities.removeLast()
                    identities.insert(interpreter, at: position)
                    position += 1
                }
            }
            guard position > previous, position <= identities.count else { return nil }
            identities.insert(identity, at: position)
            previous = position
        }
        let entries = (env ?? [:]).sorted { $0.key.utf8.lexicographicallyPrecedes($1.key.utf8) }
            .map { [$0.key, $0.value] }
        let location = [cwd, String(directory.device), String(directory.inode), String(directory.birthtimeNs)]
        let context: [Any] = ["node", nodeId as Any, agentId as Any, location, entries, identities]
        guard let digest = self.digest(context) else { return nil }
        return self.digest([digest, command])
    }

    private static func digest(_ value: [Any]) -> String? {
        guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.withoutEscapingSlashes])
        else { return nil }
        return SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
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
        agentId: String?,
        nodeId: String? = nil,
        loginScripts: [ExecHostLoginScript]? = nil,
        approvalDecision: ExecApprovalDecision? = nil,
        approvalSource: ExecApprovalRequestSource? = nil,
        skillBinsCache: SkillBinsCache = .shared) async -> ExecApprovalEvaluation
    {
        let searchPaths = await self.searchPaths.value
        let effectiveCwd = ExecCommandResolution.canonicalApprovalCwd(cwd)
        let trimmedAgent = agentId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedAgentId = (trimmedAgent?.isEmpty == false) ? trimmedAgent : nil
        let approvals = await ExecApprovalsStore.resolve(agentId: normalizedAgentId)
        let security = approvals.agent.security
        let ask = approvals.agent.ask
        let shellWrapper = ExecShellWrapperParser.extract(command: command, rawCommand: rawCommand).isWrapper
        let env = HostEnvSanitizer.sanitize(
            searchPaths: searchPaths,
            overrides: envOverrides,
            shellWrapper: shellWrapper)
        let effectiveDisplayCommand = displayCommand ??
            ExecCommandFormatter.displayString(for: command, rawCommand: rawCommand)
        if let launchers = ExecLoginApproval.launchers(command: command, cwd: effectiveCwd, env: env) {
            let directory = ExecCommandResolution.captureApprovalCwdSnapshot(effectiveCwd)
            let policy = ExecApprovalPolicySnapshot(resolved: approvals)
            let denial = ExecHostRequestEvaluator.denialBeforeMatching(
                policy: policy,
                approvalDecision: approvalDecision,
                approvalSource: approvalSource)
            let operation = denial == nil && approvals.unavailableReason == nil ? ExecLoginApproval.operation(
                command: command,
                launchers: launchers,
                directory: directory,
                env: envOverrides,
                agentId: normalizedAgentId,
                nodeId: nodeId,
                loginScripts: loginScripts) : nil
            let marker = (directory?.birthtimeNs ?? 0) > 0 ? operation.map { ExecLoginApproval.prefix + $0 } : nil
            let match = approvals.allowlist.first {
                ($0.source == "allow-always" && $0.pattern == marker && $0.commandText == nil && $0.argPattern == nil)
                    || ($0.source == nil && $0.pattern == "*" && $0.argPattern == nil)
            }
            return ExecApprovalEvaluation(
                displayCommand: effectiveDisplayCommand,
                agentId: normalizedAgentId,
                security: security,
                ask: ask,
                askFallback: approvals.agent.askFallback,
                env: env,
                resolution: launchers.last,
                allowlistResolutions: launchers,
                boundCommand: operation == nil ? nil : command,
                allowAlwaysPatterns: normalizedAgentId == nil ? [] : marker
                    .map { [ExecAllowAlwaysPattern(pattern: $0)] } ?? [],
                allowlistMatches: [match].compactMap(\.self),
                allowlistAuthorizationSatisfied: match != nil,
                allowlistMatch: security == .allowlist ? match : nil,
                skillTrust: nil,
                policySnapshot: policy,
                unavailableReason: approvals.unavailableReason,
                loginOperation: operation,
                requiresLoginReview: true)
        }
        let allowlistRawCommand = ExecSystemRunCommandValidator.allowlistEvaluationRawCommand(
            command: command,
            rawCommand: rawCommand)
        let allowlistResolutions = ExecCommandResolution.resolveForAllowlist(
            command: command,
            rawCommand: allowlistRawCommand,
            cwd: effectiveCwd,
            env: env,
            bindProfiles: security == .allowlist || ask != .off || approvalDecision != nil || approvalSource != nil)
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
        let allowlistMatches = ExecAllowlistMatcher.matchAll(
            entries: approvals.allowlist,
            resolutions: allowlistResolutions)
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
            allowlistResolutions: allowlistResolutions,
            boundCommand: boundCommand,
            allowAlwaysPatterns: allowAlwaysPatterns,
            allowlistMatches: allowlistMatches,
            allowlistAuthorizationSatisfied: allowlistAuthorizationSatisfied,
            allowlistMatch: allowlistSatisfied ? allowlistMatches.first : nil,
            skillTrust: skillTrust,
            policySnapshot: ExecApprovalPolicySnapshot(resolved: approvals),
            unavailableReason: approvals.unavailableReason)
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
