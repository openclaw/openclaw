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
    var loginOperation: ExecLoginApproval.Operation?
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

    private static func lookupChanges(
        in launchers: [ExecCommandResolution],
        inherited: Bool) -> Bool?
    {
        var changed = inherited
        for launcher in launchers {
            guard !changed || launcher.rawExecutable.hasPrefix("/") else { return nil }
            changed = changed || launcher.changesLoginLookup
        }
        return changed
    }

    static func launchers(
        command: [String],
        cwd: String,
        env: [String: String],
        depth: Int = 0,
        lookupChanged: Bool = false,
        directoryChanged: Bool = false) -> [ExecCommandResolution]?
    {
        let outer = self.resolveLaunchers(command: command, cwd: cwd, env: env, directoryChanged: directoryChanged)
        guard let selected = outer.last, let invocation = selected.argv else { return [] }
        let moved = selected.loginDirectoryChanged
        let lookup = self.lookupChanges(in: outer, inherited: lookupChanged)
        if self.applies(to: command, selected: selected) {
            guard let lookup else { return [] }
            if let script = ExecCommandResolution.literalShellScriptArgv(invocation, allowDispatch: depth > 0) {
                let inner = self.resolveLaunchers(command: script, cwd: cwd, env: env, directoryChanged: moved)
                guard !inner.isEmpty, self.lookupChanges(in: inner, inherited: lookup) != nil else { return [] }
                return outer + inner
            }
            guard depth == 0 else { return outer }
            guard let payload = self.payloadLaunchers(
                invocation, cwd: cwd, env: env, directoryChanged: moved, lookupChanged: lookup)
            else { return [] }
            return outer + payload
        }
        let shell = ExecShellWrapperParser.extractForAllowlist(command: invocation, rawCommand: nil)
        let nested = ExecCommandResolution.allowlistCommands(command: invocation, shell: shell)
        for step in nested where step != invocation {
            guard depth < ExecEnvInvocationUnwrapper.maxWrapperDepth else { return [] }
            let words = ExecCommandResolution.unwrappingShellDispatch(step)
            guard !words.isEmpty else { continue }
            guard let target = self.launchers(
                command: words,
                cwd: cwd,
                env: env,
                depth: depth + 1,
                lookupChanged: lookup ?? true,
                directoryChanged: moved)
            else { continue }
            guard nested.count == 1, !target.isEmpty, let lookup else { return [] }
            guard depth == 0, let child = target.last, let login = child.argv,
                  self.applies(to: login, selected: child) else { return outer + target }
            guard let changed = self.lookupChanges(in: target, inherited: lookup),
                  let payload = self.payloadLaunchers(
                      login, cwd: cwd, env: env, directoryChanged: child.loginDirectoryChanged, lookupChanged: changed)
            else { return [] }
            return outer + payload + target
        }
        return nil
    }

    private static func payloadLaunchers(
        _ login: [String],
        cwd: String,
        env: [String: String],
        depth: Int = 0,
        directoryChanged: Bool = false,
        lookupChanged: Bool) -> [ExecCommandResolution]?
    {
        guard depth < ExecEnvInvocationUnwrapper.maxWrapperDepth,
              let commands = ExecCommandResolution.loginPayloadCommands(login) else { return nil }
        var payload: [ExecCommandResolution] = []
        var changedDirectory = directoryChanged
        for (words, literal) in commands {
            if let command = words.first, ["cd", "chdir", "popd", "pushd"].contains(command) {
                changedDirectory = true
            }
            let executables = self.resolveLaunchers(
                command: words, cwd: cwd, env: env, directoryChanged: changedDirectory)
            guard let launcher = executables.last, let target = launcher.argv,
                  let lookup = self.lookupChanges(in: executables, inherited: lookupChanged) else { return nil }
            if !literal {
                guard executables.count == 1, !ExecCommandResolution.isUnsafeReusableExecutionTarget(launcher),
                      let program = self.program(launcher, supplied: nil),
                      program.file == nil, !program.readsCommands else { return nil }
            }
            if let shell = self.shell(target, selected: launcher.resolvedRealPath) {
                guard let inner = self.payloadLaunchers(
                    shell,
                    cwd: cwd,
                    env: env,
                    depth: depth + 1,
                    directoryChanged: launcher.loginDirectoryChanged,
                    lookupChanged: lookup)
                else { return nil }
                payload.append(contentsOf: inner)
            }
            for launcher in executables {
                let raw = launcher.rawExecutable
                if raw.contains("/"), launcher.resolvedPath == nil || (changedDirectory && !raw.hasPrefix("/")) {
                    return nil
                }
                guard launcher.resolvedPath != nil else { continue }
                payload.append(launcher)
            }
        }
        return payload
    }

    private static func resolveLaunchers(
        command: [String],
        cwd: String,
        env: [String: String],
        directoryChanged: Bool) -> [ExecCommandResolution]
    {
        ExecCommandResolution.resolveCommands(
            [command], mode: .login, cwd: cwd, env: env, loginDirectoryChanged: directoryChanged)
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

    struct Operation: Equatable, Sendable {
        let identifier: String
        let readsTerminal: Bool

        var marker: String? {
            self.readsTerminal ? nil : ExecLoginApproval.prefix + self.identifier
        }
    }

    private struct Program {
        var file: (Int, String)?
        var readsCommands = false
    }

    private static func phpProgram(_ argv: [String]) -> Program? {
        var selected = Program()
        var index = 1
        while index < argv.count {
            let token = argv[index]
            defer { index += 1 }
            if token == "--" { break }
            if !token.hasPrefix("-") {
                if selected.file == nil { return Program(file: (index, token)) }
                break
            }
            if token == "--no-php-ini" || token.range(of: #"^-[nq]+$"#, options: .regularExpression) != nil {
                continue
            }
            guard selected.file == nil else { return nil }
            guard let prefix = token.range(of: #"^(?:--file(?==|$)|-[nq]*f)"#, options: .regularExpression)
            else { return nil }
            let file: String
            if prefix.upperBound == token.endIndex {
                index += 1
                guard index < argv.count else { return nil }
                file = argv[index]
            } else {
                file = String(token[prefix.upperBound...].dropFirst(token.hasPrefix("--") ? 1 : 0))
            }
            guard !file.isEmpty, file != "-" else { return nil }
            selected.file = (index, file)
        }
        return selected
    }

    private static func debuggerProgram(_ argv: [String], lldb: Bool) -> Program? {
        var selected = Program()
        var batch = false
        var hasCommand = !lldb
        var informational = false
        var firstCommand = Int.max
        var relativeFile = -1
        var index = 1
        while index < argv.count {
            let token = argv[index]
            defer { index += 1 }
            if token == "--" { break }
            guard token.hasPrefix("-") else { continue }
            let parts = token.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            let flag = String(parts[0].dropFirst(token.hasPrefix("--") ? 2 : 1))
            if !lldb, flag == "args" { break }
            if ["-h", "-v", "--help", "--version"].contains(token) {
                informational = true
                continue
            }
            let batchOptions = lldb ? ["-b", "--batch"] : ["-batch", "--batch", "-batch-silent", "--batch-silent"]
            if batchOptions.contains(token) {
                batch = true
                continue
            }
            let switches = lldb
                ? ["x", "Q", "no-lldbinit", "source-quietly"]
                : ["q", "quiet", "silent", "nx", "nh", "nowindows", "nw"]
            if switches.contains(flag) { continue }
            let files = lldb
                ? ["s", "S", "K", "source", "source-before-file", "source-on-crash"]
                : ["x", "ix", "eix", "command", "init-command", "early-init-command"]
            let commands = lldb
                ? ["o", "O", "k", "one-line", "one-line-before-file", "one-line-on-crash"]
                : ["ex", "iex", "eiex", "eval-command", "init-eval-command", "early-init-eval-command"]
            let phase = self.debuggerPhase(flag)
            if parts.count == 1 { index += 1 }
            guard index < argv.count else { return nil }
            hasCommand = hasCommand || phase != 3
            if commands.contains(flag) {
                guard phase >= relativeFile else { return nil }
                firstCommand = min(firstCommand, phase)
                continue
            }
            guard files.contains(flag), selected.file == nil else { return nil }
            let file = parts.count == 2 ? String(parts[1]) : argv[index]
            guard !file.isEmpty, file != "-" else { return nil }
            if !file.hasPrefix("/") { relativeFile = phase }
            guard firstCommand > relativeFile else { return nil }
            selected.file = (index, file)
        }
        selected.readsCommands = !informational && !(batch && hasCommand)
        return selected
    }

    private static func debuggerPhase(_ flag: String) -> Int {
        if flag.hasPrefix("ei") || flag.hasPrefix("early-init-") { return 0 }
        if flag.hasPrefix("i") || flag == "O" || flag == "S" || flag.hasSuffix("-before-file") { return 1 }
        if flag == "k" || flag == "K" || flag.hasSuffix("-on-crash") { return 3 }
        return 2
    }

    private static func program(_ launcher: ExecCommandResolution, supplied: Int?) -> Program? {
        guard let argv = launcher.argv, let selected = launcher.resolvedRealPath else { return nil }
        if let shell = self.shell(argv, selected: selected) {
            guard ExecShellMultiplexer.posixShellNames.contains(ExecShellMultiplexer.normalizedExecutable(selected))
            else { return nil }
            let startup = ExecInlineCommandParser.posixLoginStartup(
                shell,
                flags: ExecShellWrapperParser.posixInlineFlags)
            return Program(file: startup.scriptIndex.map { ($0, argv[$0]) }, readsCommands: startup.readsCommands)
        }
        let name = ExecCommandToken.basenameLower(selected).replacingOccurrences(
            of: #"-?\d+(?:\.\d+)*t?$"#, with: "", options: .regularExpression)
        if name == "php" { return self.phpProgram(argv) }
        if ["gdb", "gdb-multiarch", "lldb"].contains(name) {
            return self.debuggerProgram(argv, lldb: name == "lldb")
        }
        if name == "irb" {
            var index = 1
            while argv.indices.contains(index), argv[index] == "-f" {
                index += 1
            }
            if argv.indices.contains(index), argv[index] == "--" {
                index += 1
            } else if argv.indices.contains(index), argv[index].hasPrefix("-") {
                return ["-v", "-h", "--version", "--help"].contains(argv[index]) ? Program() : nil
            }
            return argv.indices.contains(index) ? Program(file: (index, argv[index])) : Program(readsCommands: true)
        }
        if let supplied, supplied > 0,
           argv.indices.contains(supplied) { return Program(file: (supplied, argv[supplied])) }
        let python = name == "python" || name == "pypy"
        guard python || ["node", "nodejs", "perl", "ruby", "lua", "luajit", "julia", "jshell"].contains(name)
        else {
            return ExecCommandResolution.isInterpreterLikePersistentGrantTarget(launcher) ? nil : Program()
        }
        var argument = 1
        if python {
            while argv.indices.contains(argument), argv[argument] == "-u" {
                argument += 1
            }
            if argv.indices.contains(argument), argv[argument] == "-c" { return Program() }
        }
        guard argv.indices.contains(argument), !argv[argument].hasPrefix("-"),
              name != "jshell" || argument + 1 == argv.count else { return nil }
        return Program(file: (argument, argv[argument]))
    }

    static func operation(
        command: [String],
        launchers: [ExecCommandResolution],
        directory: ExecApprovalCwdSnapshot?,
        env: [String: String]?,
        agentId: String?,
        nodeId: String?,
        loginScripts: [ExecHostLoginScript]? = nil,
        inputIsTerminal: Bool = isatty(STDIN_FILENO) == 1) -> Operation?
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
               .scriptIndex != nil
        {
            supplied = nil
        }
        var hasConsole = false
        var scripts: [(position: Int, launcher: Int, file: String)] = []
        for (index, launcher) in launchers.enumerated() {
            let hint = supplied?.first { $0.launcher == index }
            guard let program = self.program(launcher, supplied: hint?.argument) else { return nil }
            hasConsole = hasConsole || program.readsCommands
            guard let (argument, file) = program.file else { continue }
            guard hint == nil || hint?.argument == argument,
                  !launcher.loginDirectoryChanged || file.hasPrefix("/") else { return nil }
            scripts.append((hint?.position ?? launchers.count + scripts.count, index, file))
        }
        if let supplied, !supplied.isEmpty, supplied.count != scripts.count { return nil }
        var previous = 0
        for script in scripts {
            guard let identity = scriptIdentity(script.file) else { return nil }
            var position = script.position
            if scripts.count == 1, script.launcher == launchers.count - 1,
               let argv = launchers[script.launcher].argv,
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
        guard let digest = self.digest(context), let identifier = self.digest([digest, command]) else { return nil }
        return Operation(identifier: identifier, readsTerminal: hasConsole && inputIsTerminal)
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
            let marker = (directory?.birthtimeNs ?? 0) > 0 ? operation?.marker : nil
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
