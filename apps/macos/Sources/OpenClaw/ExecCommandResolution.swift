import CryptoKit
import Darwin
import Foundation

struct ExecAllowAlwaysPattern: Sendable, Hashable {
    let pattern: String
    let argPattern: String?

    init(pattern: String, argPattern: String? = nil) {
        self.pattern = pattern
        self.argPattern = argPattern
    }
}

struct ExecApprovalCwdSnapshot: Sendable, Equatable {
    let path: String
    let device: UInt64
    let inode: UInt64
    let birthtimeNs: Int64
}

struct ExecApprovalExecutableSnapshot: Sendable, Equatable {
    enum Check: Sendable {
        case identity, content, protectedEnv
    }

    let rawExecutable: String
    let invocation: String?
    let check: Check
    let content: SHA256.Digest?
    let path: String
    let device: UInt64
    let inode: UInt64
}

struct ExecCommandResolution {
    static let approvalCwdDriftDeniedMessage =
        "SYSTEM_RUN_DENIED: approval cwd changed before execution"

    static func canonicalApprovalCwd(_ cwd: String?) -> String {
        // Policy hashes also accept missing paths; execution requires the fallible snapshot below.
        self.existingApprovalPath(cwd) ?? URL(fileURLWithPath: cwd ?? FileManager.default.currentDirectoryPath)
            .standardizedFileURL.path
    }

    static func existingApprovalPath(_ path: String?) -> String? {
        let requestedPath = path ?? FileManager.default.currentDirectoryPath
        // Foundation can fold /private/tmp back to the /tmp symlink. Identity needs POSIX realpath.
        guard !requestedPath.utf8.contains(0), let resolved = realpath(requestedPath, nil) else { return nil }
        defer { free(resolved) }
        return String(cString: resolved)
    }

    static func captureApprovalCwdSnapshot(_ cwd: String?) -> ExecApprovalCwdSnapshot? {
        var info = stat()
        guard let canonicalPath = self.existingApprovalPath(cwd),
              lstat(canonicalPath, &info) == 0,
              info.st_mode & S_IFMT == S_IFDIR
        else { return nil }
        let created = info.st_birthtimespec
        return ExecApprovalCwdSnapshot(
            path: canonicalPath,
            device: UInt64(UInt32(bitPattern: info.st_dev)),
            inode: info.st_ino,
            birthtimeNs: Int64(created.tv_sec) &* 1_000_000_000 &+ Int64(created.tv_nsec))
    }

    static func revalidateApprovalCwdSnapshot(_ snapshot: ExecApprovalCwdSnapshot) -> Bool {
        self.captureApprovalCwdSnapshot(snapshot.path) == snapshot
    }

    static func captureApprovalExecutables(
        _ resolutions: [ExecCommandResolution],
        check: ExecApprovalExecutableSnapshot.Check = .content) -> [ExecApprovalExecutableSnapshot]
    {
        var snapshots: [ExecApprovalExecutableSnapshot] = []
        for position in resolutions.flatMap({ $0.transparentLaunchers + [$0] }) {
            if let profile = position.sandboxProfile, profile.binding == nil { return [] }
            if let snapshot = self.approvalExecutable(position, check: position.retainsInvocation ? check : .identity) {
                snapshots.append(snapshot)
            } else if position.retainsInvocation {
                return []
            }
        }
        return snapshots
    }

    private static func fileDigest(_ path: String) -> SHA256.Digest? {
        do {
            let file = try FileHandle(forReadingFrom: URL(fileURLWithPath: path))
            defer { try? file.close() }
            var hash = SHA256()
            while let chunk = try file.read(upToCount: 65536), !chunk.isEmpty {
                hash.update(data: chunk)
            }
            return hash.finalize()
        } catch {
            return nil
        }
    }

    struct SandboxProfile: Sendable {
        let requestedPath: String
        let binding: String?

        init(_ requestedPath: String, directoryKnown: Bool = true) {
            self.requestedPath = requestedPath
            guard directoryKnown, let path = ExecCommandResolution.existingApprovalPath(requestedPath),
                  let attributes = try? FileManager.default.attributesOfItem(atPath: path),
                  attributes[.type] as? FileAttributeType == .typeRegular,
                  let digest = ExecCommandResolution.fileDigest(path)
            else {
                self.binding = nil
                return
            }
            let hex = digest.map { String(format: "%02x", $0) }.joined()
            self.binding = "sandbox\0\(path)\0\(hex)\0"
        }

        var isCurrent: Bool {
            self.binding != nil && Self(self.requestedPath).binding == self.binding
        }
    }

    private static func isProtectedPath(_ path: String) -> Bool {
        var current = path
        while current.hasPrefix("/") {
            var info = stat()
            guard lstat(current, &info) == 0, info.st_uid != geteuid(),
                  access(current, W_OK) != 0, errno == EACCES || errno == EPERM || errno == EROFS
            else { return false }
            if current == "/" { return true }
            current = (current as NSString).deletingLastPathComponent
        }
        return false
    }

    private static func approvalExecutable(
        _ resolution: ExecCommandResolution,
        check: ExecApprovalExecutableSnapshot.Check) -> ExecApprovalExecutableSnapshot?
    {
        guard let path = resolution.resolvedRealPath,
              FileManager.default.isExecutableFile(atPath: path),
              let attributes = try? FileManager.default.attributesOfItem(atPath: path),
              attributes[.type] as? FileAttributeType == .typeRegular,
              let device = attributes[.systemNumber] as? NSNumber,
              let inode = attributes[.systemFileNumber] as? NSNumber
        else { return nil }
        var content: SHA256.Digest?
        if check != .identity, !path.hasPrefix("/usr/bin/"), !path.hasPrefix("/bin/") {
            content = self.fileDigest(path)
            if content == nil {
                guard check == .protectedEnv,
                      access(path, R_OK) != 0, errno == EACCES || errno == EPERM,
                      let invocation = resolution.resolvedPath,
                      self.isProtectedPath(path),
                      invocation.utf8.elementsEqual(path.utf8) || self.isProtectedPath(invocation)
                else { return nil }
            }
        }
        return ExecApprovalExecutableSnapshot(
            rawExecutable: resolution.rawExecutable,
            invocation: resolution.resolvedPath,
            check: check,
            content: content,
            path: path,
            device: device.uint64Value,
            inode: inode.uint64Value)
    }

    static func revalidateApprovalExecutable(
        _ snapshot: ExecApprovalExecutableSnapshot,
        cwd: String,
        env: [String: String]) -> Bool
    {
        // Resolve the original dispatch again: an unchanged old target does not
        // protect against a retargeted symlink or an earlier executable on PATH.
        guard let resolution = self.resolveInvocation([snapshot.rawExecutable], cwd: cwd, env: env)
        else { return false }
        return self.approvalExecutable(resolution, check: snapshot.check) == snapshot
    }

    let rawExecutable: String
    let resolvedPath: String?
    let resolvedRealPath: String?
    let executableName: String
    let cwd: String?
    let argv: [String]?
    var transparentLaunchers: [ExecCommandResolution] = []
    private var childIndex: Int?
    private(set) var sandboxProfile: SandboxProfile?
    var retainsInvocation = false
    var loginDirectoryChanged = false
    var changesLoginLookup = false
    var aliasPath: String? {
        self.retainsInvocation && self.resolvedPath != self.resolvedRealPath ? self.resolvedPath : nil
    }

    init(
        rawExecutable: String,
        resolvedPath: String?,
        resolvedRealPath: String? = nil,
        executableName: String,
        cwd: String?,
        argv: [String]? = nil)
    {
        self.rawExecutable = rawExecutable
        self.resolvedPath = resolvedPath
        self.resolvedRealPath = resolvedRealPath
        self.executableName = executableName
        self.cwd = cwd
        self.argv = argv
    }

    static func allowlistCommands(
        command: [String],
        shell: ExecShellWrapperParser.ParsedShellWrapper) -> [[String]]
    {
        // Allowlist resolution must follow actual argv execution for wrappers.
        // `rawCommand` is caller-supplied display text and may be canonicalized.
        if shell.isWrapper {
            // Fail closed when env modifiers precede a shell wrapper. This mirrors
            // system-run binding behavior where such invocations must stay bound to
            // full argv and must not be auto-allowlisted by payload-only matches.
            if ExecSystemRunCommandValidator.hasEnvManipulationBeforeShellWrapper(command) {
                return []
            }
            guard let shellCommand = shell.command,
                  let segments = splitShellCommandChain(shellCommand)
            else {
                // Fail closed: if we cannot safely parse a shell wrapper payload,
                // treat this as an allowlist miss and require approval.
                return []
            }
            return segments.map(self.tokenizeShellWords)
        }
        return [command]
    }

    static func resolveForAllowlist(
        command: [String],
        rawCommand: String?,
        cwd: String?,
        env: [String: String]?,
        bindProfiles: Bool = true) -> [ExecCommandResolution]
    {
        let shell = ExecShellWrapperParser.extractForAllowlist(command: command, rawCommand: rawCommand)
        let commands = self.allowlistCommands(command: command, shell: shell)
        guard !commands.isEmpty else { return [] }
        var resolutions: [ExecCommandResolution] = []
        if shell.isWrapper, command.first.map(ExecCommandToken.basenameLower) == "sh" {
            guard var launcher = self.resolveInvocation(command, cwd: cwd, env: env) else { return [] }
            if launcher.resolvedRealPath != "/bin/sh" {
                launcher.retainsInvocation = true
                resolutions.append(launcher)
            }
        }
        return self.resolveCommands(
            commands,
            mode: shell.isWrapper ? .shell : .direct,
            cwd: cwd,
            env: env,
            bindProfiles: bindProfiles,
            initial: resolutions)
    }

    enum DispatchMode {
        case direct, shell, login
    }

    static func resolveCommands(
        _ commands: [[String]],
        mode: DispatchMode,
        cwd: String?,
        env: [String: String]?,
        bindProfiles: Bool = true,
        initial: [ExecCommandResolution] = [],
        loginDirectoryChanged: Bool = false) -> [ExecCommandResolution]
    {
        var resolutions = initial
        for command in commands {
            var current = command
            var transparent: [ExecCommandResolution] = []
            var envOnly = false
            var directoryChanged = loginDirectoryChanged
            var retained = resolutions.first?.retainsInvocation == true
            for _ in 0..<ExecEnvInvocationUnwrapper.maxWrapperDepth {
                var profile: String?
                guard let index = self.childIndex(
                    in: current, mode: mode, profile: &profile, directoryChanged: &directoryChanged),
                    var launcher = self.resolveInvocation(current, cwd: cwd, env: env)
                else { break }
                if index == current.count {
                    envOnly = true
                    break
                }
                if mode == .login, launcher.rawExecutable != current.first { return [] }
                let name = ExecCommandToken.basenameLower(launcher.rawExecutable)
                if let target = launcher.resolvedRealPath.map(ExecCommandToken.basenameLower),
                   target != name, self.isUnsafeReusableName(target)
                {
                    break
                }
                if mode == .login, name == "env" {
                    let modifiers = current[1..<index]
                    launcher.changesLoginLookup = modifiers.contains {
                        $0.hasPrefix("PATH=") || ($0.hasPrefix("-") && $0 != "--")
                    }
                }
                if let profile, bindProfiles {
                    let root = cwd ?? FileManager.default.currentDirectoryPath
                    let absolute = profile.hasPrefix("/")
                    launcher.sandboxProfile = SandboxProfile(
                        absolute ? profile : "\(root)/\(profile)", directoryKnown: absolute || !directoryChanged)
                }
                launcher.childIndex = index
                retained = true
                launcher.retainsInvocation = true
                if mode != .login, launcher.resolvedRealPath == "/usr/bin/env" {
                    transparent.append(launcher)
                } else {
                    launcher.transparentLaunchers = transparent
                    transparent = []
                    resolutions.append(launcher)
                }
                current = Array(current[index...])
            }
            guard var resolution = self.resolveInvocation(current, cwd: cwd, env: env) else { return [] }
            if mode == .login {
                guard resolution.rawExecutable == current.first else { return [] }
                resolution.loginDirectoryChanged = directoryChanged
                if !envOnly, ExecCommandToken.basenameLower(resolution.rawExecutable) == "env", current.count > 1 {
                    return []
                }
            }
            resolution.transparentLaunchers = transparent
            resolution.retainsInvocation = retained
            resolutions.append(resolution)
        }
        return resolutions
    }

    private static func childIndex(
        in command: [String],
        mode: DispatchMode,
        profile: inout String?,
        directoryChanged: inout Bool) -> Int?
    {
        guard let token = command.first else { return nil }
        let name = ExecCommandToken.basenameLower(token)
        if name == "env" {
            guard let next = ExecEnvInvocationUnwrapper.unwrapWithMetadata(command, loginPayload: mode == .login),
                  mode == .login || !next.usesModifiers else { return nil }
            directoryChanged = directoryChanged || next.changesDirectory
            return command.count - next.command.count
        }
        guard mode != .shell,
              ["nice", "nohup", "time", "arch", "caffeinate", "stdbuf", "flock", "timeout", "sandbox-exec"]
                  .contains(name) else { return nil }
        var index = 1
        var hasProfile = false
        while index < command.count, command[index].hasPrefix("-") {
            let option = command[index]
            index += 1
            if option == "--", name != "arch" { break }
            if name == "sandbox-exec" {
                guard index < command.count, !command[index].isEmpty else { return nil }
                switch option {
                case "-p", "-f":
                    guard !hasProfile else { return nil }
                    hasProfile = true
                    if option == "-f" { profile = command[index] }
                case "-D" where command[index].contains("="): break
                default: return nil
                }
                index += 1
            } else {
                guard let width = self.optionWidth(name, option: option, value: command.dropFirst(index).first)
                else { return nil }
                index += width
            }
        }
        if name == "flock" || name == "timeout" {
            guard index < command.count, !command[index].isEmpty else { return nil }
            index += 1
        }
        guard name != "sandbox-exec" || hasProfile, index < command.count, !command[index].isEmpty,
              !command[index].hasPrefix("-"),
              command[index] == command[index].trimmingCharacters(in: .whitespacesAndNewlines)
        else { return nil }
        return index
    }

    private static func optionWidth(_ name: String, option: String, value: String?) -> Int? {
        let parts = option.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
        let flag = String(parts[0])
        let width = parts.count == 2 ? 0 : 1
        let operand = width == 0 ? String(parts[1]) : value
        switch name {
        case "nice":
            if flag == "-n" || flag == "--adjustment" || flag == "--priority" {
                return operand.flatMap(Int.init) == nil ? nil : width
            }
            return option.wholeMatch(of: #/-(?:n[+-]?)?[0-9]+/#) == nil ? nil : 0
        case "time":
            if ["-a", "-l", "-p", "-h", "-q", "-v", "--append", "--quiet", "--verbose"].contains(option) { return 0 }
            return ["-f", "--format"].contains(flag) ? width : nil
        case "arch":
            let architectures = ["arm64", "arm64e", "i386", "x86_64", "x86_64h"]
            if option == "-arch" { return architectures.contains(value ?? "") ? 1 : nil }
            return ["-32", "-64"].contains(option) || architectures.contains(String(option.dropFirst())) ? 0 : nil
        case "caffeinate":
            if ["-d", "-i", "-m", "-s", "-u"].contains(option) { return 0 }
            return ["-t", "-w"].contains(flag) && operand.flatMap(UInt.init) != nil ? width : nil
        case "stdbuf":
            return ["-i", "-o", "-e", "--input", "--output", "--error"].contains(flag) ? width : nil
        case "flock":
            if option.wholeMatch(of: #/-[eFnsxo]+/#) != nil ||
                ["--close", "--exclusive", "--nb", "--no-fork", "--nonblock", "--shared", "--verbose"].contains(option)
            { return 0 }
            return ["-E", "-w", "--conflict-exit-code", "--timeout", "--wait"].contains(flag) ? width : nil
        case "timeout":
            if ["--foreground", "--preserve-status", "-v", "--verbose"].contains(option) { return 0 }
            return ["-k", "-s", "--kill-after", "--signal"].contains(flag) ? width : nil
        default:
            return nil
        }
    }

    static func resolveAllowAlwaysPatterns(
        command: [String],
        cwd: String?,
        env: [String: String]?,
        rawCommand: String? = nil,
        selection: (positions: [ExecCommandResolution], bound: [String]?)? = nil) -> [ExecAllowAlwaysPattern]
    {
        let effectiveCwd = self.canonicalApprovalCwd(cwd)
        let positions = selection?.positions ?? self.resolveForAllowlist(
            command: command, rawCommand: rawCommand, cwd: effectiveCwd, env: env)
        if let child = positions.last, child.retainsInvocation {
            let bound = if let selection {
                selection.bound
            } else {
                self.bindForAllowlistExecution(command: command, rawCommand: rawCommand, resolutions: positions)
            }
            guard bound != nil, !self.isInterpreterLikePersistentGrantTarget(child) else { return [] }
            return positions.compactMap { position in
                guard let path = position.resolvedRealPath, let argv = position.argv else { return nil }
                return ExecAllowAlwaysPattern(
                    pattern: path,
                    argPattern: position.approvalPattern(argv: argv, cwd: effectiveCwd))
            }
        }
        var patterns: [ExecAllowAlwaysPattern] = []
        var seen = Set<ExecAllowAlwaysPattern>()
        self.collectAllowAlwaysPatterns(
            command: command,
            cwd: effectiveCwd,
            env: env,
            rawCommand: rawCommand,
            depth: 0,
            patterns: &patterns,
            seen: &seen)
        return patterns
    }

    /// Reusable authorization must execute the same canonical executable that
    /// was matched. A non-login `sh -c` transport may bind a static command
    /// directly; login shells and other modes stay gated.
    static func bindForAllowlistExecution(
        command: [String],
        rawCommand: String?,
        resolutions: [ExecCommandResolution]) -> [String]?
    {
        let shell = ExecShellWrapperParser.extractForAllowlist(
            command: command,
            rawCommand: rawCommand)
        guard let resolution = resolutions.last,
              let argv = resolution.argv,
              !argv.isEmpty
        else { return nil }

        if shell.isWrapper {
            guard let payload = self.staticNodeShellPayload(command: command, parsed: shell),
                  self.tokenizeShellWords(payload) == argv
            else { return nil }
        }

        guard let realPath = resolution.resolvedRealPath,
              FileManager().isExecutableFile(atPath: realPath)
        else { return nil }
        guard !self.isUnsafeReusableExecutionTarget(resolution) else { return nil }
        let child = resolution.retainsInvocation ? resolution.resolvedPath ?? realPath : realPath
        var bound = [child] + Array(argv.dropFirst())
        for launcher in resolutions.dropLast().reversed() {
            guard let source = launcher.argv,
                  let executable = launcher.resolvedPath,
                  source.first == launcher.rawExecutable,
                  FileManager().isExecutableFile(atPath: executable)
            else { return nil }
            if shell.isWrapper {
                guard resolutions.count == 2, source == command, argv.first == child else { return nil }
                return [executable] + source.dropFirst()
            }
            if let profile = launcher.sandboxProfile, profile.binding == nil { return nil }
            guard let index = launcher.childIndex, source.count - index >= bound.count else { return nil }
            bound = [executable] + source.dropFirst().dropLast(bound.count) + bound
        }
        return bound
    }

    /// Bind only the static non-login transport. Login startup files execute
    /// outside the matched argv, and other shell modes change semantics.
    private static func staticNodeShellPayload(
        command: [String],
        parsed: ExecShellWrapperParser.ParsedShellWrapper) -> String?
    {
        guard command.count == 3,
              ExecCommandToken.basenameLower(command[0]) == "sh",
              command[1] == "-c",
              let payload = parsed.command,
              self.isStaticShellPayload(payload),
              !self.isShellAssignment(self.tokenizeShellWords(payload).first ?? ""),
              splitShellCommandChain(payload)?.count == 1
        else { return nil }
        return payload
    }

    private static func isShellAssignment(_ word: String) -> Bool {
        word.range(
            of: #"^[A-Za-z_][A-Za-z0-9_]*\+?="#,
            options: .regularExpression) != nil
    }

    static func unwrappingShellDispatch(_ step: [String]) -> [String] {
        var words = step[...]
        while let name = words.first, name == "command" || name == "exec" {
            words = words.dropFirst()
            if name == "command" { words = words.drop(while: { $0 == "-p" }) }
            if name == "exec", words.first == "-a" { words = words.dropFirst(2) }
            if words.first == "--" {
                words = words.dropFirst()
            } else if words.first?.hasPrefix("-") == true {
                return []
            }
            if name == "exec" { break }
        }
        return Array(words)
    }

    private static let unsupportedLoginCommands: Set<String> = [
        "source", ".", "builtin", "eval", "if", "then", "elif", "else", "fi", "for", "in", "do", "done",
        "while", "until", "case", "esac", "select", "function", "coproc", "!", "{", "}",
    ]

    static func loginPayloadCommands(_ command: [String]) -> [(words: [String], literal: Bool)]? {
        let flags = ExecShellWrapperParser.posixInlineFlags
        guard let text = ExecInlineCommandParser.extractInlineCommand(command, flags: flags, allowCombinedC: true)
        else { return [] }
        guard let steps = self.splitShellCommandChain(text) else { return nil }
        var commands: [([String], Bool)] = []
        for step in steps {
            let words = self.tokenizeShellWords(step)
            let prefix = words.prefix(while: self.isShellAssignment)
            if !prefix.isEmpty {
                guard step.hasPrefix(prefix.joined(separator: " ") + " "),
                      prefix.allSatisfy({ assignment in
                          let name = assignment.prefix { $0 != "=" }
                          return !name.hasSuffix("+") && !["PATH", "BASH_ENV", "ENV", "ZDOTDIR"].contains(String(name))
                      }) else { return nil }
            }
            let argv = self.unwrappingShellDispatch(Array(words.dropFirst(prefix.count)))
            guard let first = argv.first, !first.isEmpty, !self.unsupportedLoginCommands.contains(first)
            else { return nil }
            let literal = self.isStaticShellPayload(step)
            guard literal || (argv == words && step.hasPrefix(first + " ") && self.isStaticShellPayload(first))
            else { return nil }
            commands.append((argv, literal))
        }
        return commands
    }

    static func literalShellScriptArgv(_ command: [String], allowDispatch: Bool) -> [String]? {
        let flags = ExecShellWrapperParser.posixInlineFlags
        guard let text = ExecInlineCommandParser.extractInlineCommand(command, flags: flags, allowCombinedC: true),
              self.isStaticShellPayload(text) else { return nil }
        let payload = self.tokenizeShellWords(text)
        let words = allowDispatch ? self.unwrappingShellDispatch(payload) : payload
        guard let executable = words.first,
              ExecShellMultiplexer.posixShellNames.contains(ExecShellMultiplexer.normalizedExecutable(executable))
        else { return nil }
        return ExecInlineCommandParser.posixLoginStartup(words, flags: flags).scriptIndex == nil ? nil : words
    }

    private static func isStaticShellPayload(_ payload: String) -> Bool {
        var inSingle = false
        var inDouble = false
        var escaped = false
        // sh lexes bytes and every shell metacharacter is one ASCII scalar, so
        // walk Unicode scalars. A Character is a grapheme cluster: a quote,
        // blank, or operator followed by a combining mark (or the LF of a
        // CRLF) would not compare equal to its ASCII metacharacter.
        for ch in payload.unicodeScalars {
            if escaped {
                if ch == "\n" {
                    return false
                }
                if inDouble, ch != "$", ch != "`", ch != "\"", ch != "\\" {
                    // POSIX double quotes preserve the backslash here, while
                    // our argv tokenizer removes it. Reject semantic drift.
                    return false
                }
                escaped = false
                continue
            }
            if ch == "\\", !inSingle {
                escaped = true
                continue
            }
            if ch == "'", !inDouble {
                inSingle.toggle()
                continue
            }
            if ch == "\"", !inSingle {
                inDouble.toggle()
                continue
            }
            if inSingle {
                continue
            }
            if ch == "$" || ch == "`" {
                return false
            }
            if !inDouble,
               "*?[]<>|&;\n{}()#~!".unicodeScalars.contains(ch)
            {
                return false
            }
        }
        return !escaped && !inSingle && !inDouble
    }

    static func isUnsafeReusableExecutionTarget(_ resolution: ExecCommandResolution) -> Bool {
        [resolution.rawExecutable, resolution.resolvedPath, resolution.resolvedRealPath]
            .compactMap(\.self)
            .map(ExecCommandToken.basenameLower)
            .contains(where: self.isUnsafeReusableName)
    }

    private static func isUnsafeReusableName(_ name: String) -> Bool {
        ExecShellWrapperParser.isShellWrapperExecutable(name) || self.unsafeReusableDispatchCarrierNames.contains(name)
    }

    static func resolve(
        command: [String],
        cwd: String?,
        env: [String: String]?) -> ExecCommandResolution?
    {
        let effective = ExecEnvInvocationUnwrapper.unwrapDispatchWrappersForResolution(command)
        return self.resolveInvocation(effective, cwd: cwd, env: env)
    }

    private static func resolveInvocation(
        _ effective: [String],
        cwd: String?,
        env: [String: String]?) -> ExecCommandResolution?
    {
        guard let raw = effective.first?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return nil
        }
        let expanded = raw.hasPrefix("~") ? (raw as NSString).expandingTildeInPath : raw
        let hasPathSeparator = expanded.contains("/") || expanded.contains("\\")
        let resolvedPath: String? = {
            if hasPathSeparator {
                if expanded.hasPrefix("/") {
                    return expanded
                }
                let base = cwd?.trimmingCharacters(in: .whitespacesAndNewlines)
                let root = (base?.isEmpty == false) ? base! : FileManager().currentDirectoryPath
                return URL(fileURLWithPath: root).appendingPathComponent(expanded).path
            }
            let searchPaths = self.searchPaths(from: env)
            return CommandResolver.findExecutable(named: expanded, searchPaths: searchPaths)
        }()
        let normalizedPath = resolvedPath.map { URL(fileURLWithPath: $0).standardizedFileURL.path }
        let resolvedRealPath = normalizedPath.map {
            URL(fileURLWithPath: $0).resolvingSymlinksInPath().standardizedFileURL.path
        }
        let name = normalizedPath.map { URL(fileURLWithPath: $0).lastPathComponent } ?? expanded
        return ExecCommandResolution(
            rawExecutable: expanded,
            resolvedPath: normalizedPath,
            resolvedRealPath: resolvedRealPath,
            executableName: name,
            cwd: cwd,
            argv: effective)
    }

    private static func collectAllowAlwaysPatterns(
        command: [String],
        cwd: String?,
        env: [String: String]?,
        rawCommand: String?,
        depth: Int,
        patterns: inout [ExecAllowAlwaysPattern],
        seen: inout Set<ExecAllowAlwaysPattern>)
    {
        guard depth < 3, !command.isEmpty else {
            return
        }

        let unwrapped: [String]?
        if let token0 = command.first?.trimmingCharacters(in: .whitespacesAndNewlines),
           ExecCommandToken.basenameLower(token0) == "env",
           let envUnwrapped = ExecEnvInvocationUnwrapper.unwrapWithMetadata(command),
           !envUnwrapped.command.isEmpty
        {
            guard self.resolveInvocation(command, cwd: cwd, env: env)?.resolvedRealPath == "/usr/bin/env" else {
                return
            }
            if envUnwrapped.usesModifiers,
               ExecShellWrapperParser.extractForAllowlist(
                   command: envUnwrapped.command, rawCommand: rawCommand).isWrapper
            {
                return
            }
            unwrapped = envUnwrapped.command
        } else {
            unwrapped = ExecShellMultiplexer.unwrap(command, policy: .allowlist)
        }

        let children: [[String]]
        let childRawCommand: String?
        if let unwrapped {
            children = [unwrapped]
            childRawCommand = rawCommand
        } else {
            let shell = ExecShellWrapperParser.extractForAllowlist(command: command, rawCommand: rawCommand)
            if !shell.isWrapper {
                guard let resolution = resolve(command: command, cwd: cwd, env: env),
                      !self.isInterpreterLikePersistentGrantTarget(resolution),
                      let pattern = ExecApprovalHelpers.allowlistPattern(command: command, resolution: resolution)
                else { return }
                let candidate = ExecAllowAlwaysPattern(
                    pattern: pattern,
                    argPattern: self.cwdBoundArgPattern(
                        argv: command,
                        cwd: cwd ?? FileManager.default.currentDirectoryPath))
                if seen.insert(candidate).inserted { patterns.append(candidate) }
                return
            }
            guard let shellCommand = shell.command,
                  let segments = splitShellCommandChain(shellCommand) else { return }
            if command.first.map(ExecCommandToken.basenameLower) == "sh",
               self.resolveInvocation(command, cwd: cwd, env: env)?.resolvedRealPath != "/bin/sh"
            {
                return
            }
            children = segments.map(self.tokenizeShellWords)
            childRawCommand = nil
        }

        for child in children {
            self.collectAllowAlwaysPatterns(
                command: child,
                cwd: cwd,
                env: env,
                rawCommand: childRawCommand,
                depth: depth + 1,
                patterns: &patterns,
                seen: &seen)
        }
    }

    static let cwdBoundArgPatternPrefix = "sha256:cwd-argv:v2:"

    func approvalPattern(argv: [String], cwd: String) -> String {
        Self.cwdBoundArgPattern(argv: argv, cwd: cwd, alias: self.aliasPath, profile: self.sandboxProfile?.binding)
    }

    static func cwdBoundArgPattern(
        argv: [String], cwd: String, alias: String? = nil, profile: String? = nil) -> String
    {
        let normalizedCwd = self.canonicalApprovalCwd(cwd)
        let arguments = Array(argv.dropFirst())
        let argvSubject = "\(arguments.count)\0" + arguments
            .map { "\($0.utf8.count)\0\($0)\0" }
            .joined()
        let subject = "\(normalizedCwd.utf8.count)\0\(normalizedCwd)\0\(argvSubject)"
        let prefix = alias.map { "alias\0\($0)\0" } ?? ""
        let digest = SHA256.hash(data: Data((prefix + (profile ?? "") + subject).utf8))
        return self.cwdBoundArgPatternPrefix + digest.map { String(format: "%02x", $0) }.joined()
    }

    /// Path-only durable grants are too broad for tools that can execute code
    /// from ordinary argv. This mirrors the node host's default allow-always
    /// policy; users may still configure an explicit manual rule.
    static func isInterpreterLikePersistentGrantTarget(_ resolution: ExecCommandResolution) -> Bool {
        [resolution.rawExecutable, resolution.resolvedPath, resolution.resolvedRealPath]
            .compactMap(\.self)
            .map(ExecCommandToken.basenameLower)
            .contains(where: self.isInterpreterLikeName)
    }

    private static func isInterpreterLikeName(_ value: String) -> Bool {
        let normalized = value.hasSuffix(".exe") ? String(value.dropLast(4)) : value
        if self.interpreterLikePersistentGrantNames.contains(normalized) {
            return true
        }
        let stripped = normalized.replacingOccurrences(
            of: #"-?\d+(?:\.\d+)*$"#,
            with: "",
            options: .regularExpression)
        return stripped.count >= 2 && self.interpreterLikePersistentGrantNames.contains(stripped)
    }

    private static let interpreterLikePersistentGrantNames = Set([
        "awk", "bun", "deno", "find", "gawk", "gmake", "gsed", "lua", "make", "mawk", "nawk",
        "node", "nodejs", "osascript", "perl", "php", "pypy", "pypy3", "python", "python2", "python3",
        "r", "rscript", "ruby", "sed", "xargs",
    ])

    private static let unsafeReusableDispatchCarrierNames = Set([
        "arch",
        "busybox",
        "bun",
        "bunx",
        "caffeinate",
        "chrt",
        "deno",
        "doas",
        "env",
        "flock",
        "ionice",
        "nice",
        "nohup",
        "npm",
        "npx",
        "pnpm",
        "sandbox-exec",
        "script",
        "setsid",
        "stdbuf",
        "sudo",
        "taskset",
        "time",
        "timeout",
        "toybox",
        "xcrun",
        "yarn",
    ])

    private static func tokenizeShellWords(_ command: String) -> [String] {
        let trimmed = self.trimmingShellWordSeparators(command)
        guard !trimmed.isEmpty else { return [] }

        var tokens: [String] = []
        var current = ""
        var inSingle = false
        var inDouble = false
        var escaped = false
        var tokenStarted = false

        func appendCurrent() {
            guard tokenStarted else { return }
            tokens.append(current)
            current.removeAll(keepingCapacity: true)
            tokenStarted = false
        }

        for ch in trimmed.unicodeScalars {
            if escaped {
                current.unicodeScalars.append(ch)
                tokenStarted = true
                escaped = false
                continue
            }

            if ch == "\\", !inSingle {
                tokenStarted = true
                escaped = true
                continue
            }

            if ch == "'", !inDouble {
                tokenStarted = true
                inSingle.toggle()
                continue
            }

            if ch == "\"", !inSingle {
                tokenStarted = true
                inDouble.toggle()
                continue
            }

            if self.isShellWordSeparator(ch), !inSingle, !inDouble {
                appendCurrent()
                continue
            }

            current.unicodeScalars.append(ch)
            tokenStarted = true
        }

        if escaped { current.append("\\") }
        appendCurrent()
        return tokens
    }

    private static func isShellWordSeparator(_ ch: UnicodeScalar) -> Bool {
        ch == " " || ch == "\t" || ch == "\n"
    }

    private static func trimmingShellWordSeparators(_ value: String) -> String {
        let scalars = value.unicodeScalars
        guard let start = scalars.firstIndex(where: { !self.isShellWordSeparator($0) }),
              let end = scalars.lastIndex(where: { !self.isShellWordSeparator($0) })
        else { return "" }
        return String(scalars[start...end])
    }

    private static func splitShellCommandChain(_ command: String) -> [String]? {
        let trimmed = self.trimmingShellWordSeparators(command)
        guard !trimmed.isEmpty else { return nil }

        var segments: [String] = []
        var current = ""
        var inSingle = false
        var inDouble = false
        var escaped = false
        let chars = Array(trimmed.unicodeScalars)
        var idx = 0

        func appendCurrent() -> Bool {
            let segment = self.trimmingShellWordSeparators(current)
            guard !segment.isEmpty else { return false }
            segments.append(segment)
            current.removeAll(keepingCapacity: true)
            return true
        }

        while idx < chars.count {
            let ch = chars[idx]
            let next: UnicodeScalar? = idx + 1 < chars.count ? chars[idx + 1] : nil
            let lookahead = self.nextShellSignificantCharacter(chars: chars, after: idx, inSingle: inSingle)

            if escaped {
                if ch == "\n" {
                    escaped = false
                    idx += 1
                    continue
                }
                current.unicodeScalars.append(ch)
                escaped = false
                idx += 1
                continue
            }

            if ch == "\\", !inSingle {
                if next == "\n" {
                    idx += 2
                    continue
                }
                current.unicodeScalars.append(ch)
                escaped = true
                idx += 1
                continue
            }

            if ch == "'", !inDouble {
                inSingle.toggle()
                current.unicodeScalars.append(ch)
                idx += 1
                continue
            }

            if ch == "\"", !inSingle {
                inDouble.toggle()
                current.unicodeScalars.append(ch)
                idx += 1
                continue
            }

            if !inSingle, self.shouldFailClosedForShell(ch: ch, next: lookahead, inDouble: inDouble) {
                // Fail closed on command/process substitution in allowlist mode,
                // including command substitution inside double-quoted shell strings.
                return nil
            }

            if !inSingle, !inDouble {
                let prev: UnicodeScalar? = idx > 0 ? chars[idx - 1] : nil
                if let delimiterStep = chainDelimiterStep(ch: ch, prev: prev, next: next) {
                    guard appendCurrent() else { return nil }
                    idx += delimiterStep
                    continue
                }
            }

            current.unicodeScalars.append(ch)
            idx += 1
        }

        if escaped || inSingle || inDouble {
            return nil
        }
        guard appendCurrent() else { return nil }
        return segments
    }

    private static func nextShellSignificantCharacter(
        chars: [UnicodeScalar],
        after idx: Int,
        inSingle: Bool) -> UnicodeScalar?
    {
        guard !inSingle else {
            return idx + 1 < chars.count ? chars[idx + 1] : nil
        }
        var cursor = idx + 1
        while cursor < chars.count {
            if chars[cursor] == "\\", cursor + 1 < chars.count, chars[cursor + 1] == "\n" {
                cursor += 2
                continue
            }
            return chars[cursor]
        }
        return nil
    }

    private static func shouldFailClosedForShell(ch: UnicodeScalar, next: UnicodeScalar?, inDouble: Bool) -> Bool {
        ch == "`" || (next == "(" && (ch == "$" || (!inDouble && (ch == "<" || ch == ">"))))
    }

    private static func chainDelimiterStep(ch: UnicodeScalar, prev: UnicodeScalar?, next: UnicodeScalar?) -> Int? {
        if ch == ";" || ch == "\n" {
            return 1
        }
        if ch == "&" {
            if next == "&" {
                return 2
            }
            // Keep fd redirections like 2>&1 or &>file intact.
            let prevIsRedirect = prev == ">"
            let nextIsRedirect = next == ">"
            return (!prevIsRedirect && !nextIsRedirect) ? 1 : nil
        }
        if ch == "|" {
            if next == "|" || next == "&" {
                return 2
            }
            return 1
        }
        return nil
    }

    private static func searchPaths(from env: [String: String]?) -> [String] {
        let raw = env?["PATH"]
        if let raw, !raw.isEmpty {
            return raw.split(separator: ":").map(String.init)
        }
        return CommandResolver.preferredPaths()
    }
}

enum ExecCommandFormatter {
    private static let safeDisplayScalars = CharacterSet(
        charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_@%+=:,./-")

    static func displayString(for argv: [String]) -> String {
        argv.map { arg in
            guard !arg.isEmpty else { return "\"\"" }
            if arg.unicodeScalars.allSatisfy({ self.safeDisplayScalars.contains($0) }) {
                return arg
            }
            return "\"\(self.escapeDisplayArg(arg))\""
        }.joined(separator: " ")
    }

    static func legacyDisplayString(for argv: [String]) -> String {
        argv.map { arg in
            guard !arg.isEmpty else { return "\"\"" }
            let needsQuotes = arg.contains { $0.isWhitespace || $0 == "\"" }
            guard needsQuotes else { return arg }
            return "\"\(arg.replacingOccurrences(of: "\"", with: "\\\""))\""
        }.joined(separator: " ")
    }

    private static func escapeDisplayArg(_ arg: String) -> String {
        var escaped = ""
        for scalar in arg.unicodeScalars {
            switch scalar.value {
            case 0x5C: escaped += "\\\\"
            case 0x22: escaped += "\\\""
            case 0x08: escaped += "\\b"
            case 0x0C: escaped += "\\f"
            case 0x0A: escaped += "\\n"
            case 0x0D: escaped += "\\r"
            case 0x09: escaped += "\\t"
            case 0x00...0x1F, 0x7F:
                escaped += "\\u{\(String(scalar.value, radix: 16, uppercase: true))}"
            default:
                escaped.append(String(scalar))
            }
        }
        return escaped
    }

    static func displayString(for argv: [String], rawCommand: String?) -> String {
        let trimmed = rawCommand?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !trimmed.isEmpty {
            return trimmed
        }
        return self.displayString(for: argv)
    }
}
