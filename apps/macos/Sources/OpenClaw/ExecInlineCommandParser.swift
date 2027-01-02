import Foundation

enum ExecShellMultiplexer {
    enum Policy {
        case allowlist
        case validation
    }

    private static let shellNames: Set<String> = [
        "ash", "bash", "dash", "fish", "ksh", "powershell", "pwsh", "sh", "zsh",
    ]

    static func normalizedExecutable(_ token: String) -> String {
        let base = ExecCommandToken.basenameLower(token)
        return base.hasSuffix(".exe") ? String(base.dropLast(4)) : base
    }

    static func isValidationShell(_ name: String) -> Bool {
        name == "cmd" || self.shellNames.contains(name)
    }

    static func unwrap(_ argv: [String], policy: Policy) -> [String]? {
        // Validation also recognizes Windows spellings; reusable grants retain
        // the narrower executable and applet names accepted by the allowlist.
        let normalize = policy == .validation ? self.normalizedExecutable : ExecCommandToken.basenameLower
        guard let token = argv.first, ["busybox", "toybox"].contains(normalize(token)) else { return nil }
        var appletIndex = 1
        if appletIndex < argv.count, argv[appletIndex].trimmingCharacters(in: .whitespacesAndNewlines) == "--" {
            appletIndex += 1
        }
        guard appletIndex < argv.count else { return nil }
        let applet = normalize(argv[appletIndex])
        guard self.shellNames.contains(applet) || (policy == .validation && applet == "cmd") else { return nil }
        return Array(argv[appletIndex...])
    }
}

enum ExecInlineCommandParser {
    struct Match {
        let valueTokenIndex: Int
        let inlineCommand: String?

        func payload(in argv: [String]) -> String? {
            if let inlineCommand { return inlineCommand }
            guard argv.indices.contains(self.valueTokenIndex) else { return nil }
            let value = argv[self.valueTokenIndex]
            return value.isEmpty ? nil : value
        }
    }

    private struct CombinedCommandFlag {
        let attachedCommand: String?
        let separateValueCount: Int
    }

    private static let posixShellOptionsWithSeparateValues = Set([
        "--init-file",
        "--rcfile",
        "-O",
        "-o",
        "+O",
        "+o",
    ])

    /// Bash accepts one-dash long options only before its first short option.
    /// A later -rcfile is still a short-option cluster.
    private static let bashLongOptions: Set<String> = [
        "debug", "debugger", "dump-po-strings", "dump-strings", "help", "init-file",
        "login", "noediting", "noprofile", "norc", "posix", "pretty-print", "protected",
        "rcfile", "restricted", "verbose", "version", "wordexp",
    ]

    private static func bashLongOptionPrefixEnd(_ argv: [String]) -> Int {
        let shell = ExecShellMultiplexer.normalizedExecutable(argv.first ?? "")
        guard shell == "bash" || shell == "sh" else { return 1 }
        var index = 1
        while index < argv.count {
            let token = argv[index].trimmingCharacters(in: .whitespacesAndNewlines)
            let name = token.hasPrefix("--") ? String(token.dropFirst(2)) :
                token.hasPrefix("-") ? String(token.dropFirst()) : ""
            guard self.bashLongOptions.contains(name) else { break }
            index += name == "init-file" || name == "rcfile" ? 2 : 1
        }
        return index
    }

    static func hasPosixInteractiveStartupBeforeInlineCommand(
        _ argv: [String],
        flags: Set<String>) -> Bool
    {
        self.hasPosixStartupBeforeInlineCommand(argv, flags: flags) {
            $0 == "--interactive" || self.isPosixShortOption($0, containing: "i")
        }
    }

    static func hasPosixLoginStartupBeforeInlineCommand(
        _ argv: [String],
        flags: Set<String>) -> Bool
    {
        self.hasPosixStartupBeforeInlineCommand(argv, flags: flags) {
            $0 == "--login" || self.isPosixShortOption($0, containing: "l")
        }
    }

    private static func hasPosixStartupBeforeInlineCommand(
        _ argv: [String],
        flags: Set<String>,
        matchesStartupOption: (String) -> Bool) -> Bool
    {
        var sawStartupOption = false
        let match = self.findMatch(argv, flags: flags, allowCombinedC: true, visitOption: { token in
            if matchesStartupOption(token) {
                sawStartupOption = true
            }
        })
        return match != nil && sawStartupOption
    }

    static func hasFishInitCommandOption(_ argv: [String]) -> Bool {
        self.hasFishOption(argv) {
            $0.hasPrefix("-C") || $0 == "--init-command" || $0.hasPrefix("--init-command=")
        }
    }

    static func hasFishAttachedCommandOption(_ argv: [String]) -> Bool {
        self.hasFishOption(argv) { $0.hasPrefix("-c") && $0 != "-c" }
    }

    private static func hasFishOption(_ argv: [String], matching matches: (String) -> Bool) -> Bool {
        for argument in argv.dropFirst() {
            let token = argument.trimmingCharacters(in: .whitespacesAndNewlines)
            if token.isEmpty { continue }
            if token == "--" { return false }
            if matches(token) { return true }
            if !token.hasPrefix("-"), !token.hasPrefix("+") { return false }
        }
        return false
    }

    static func reviewedOperand(_ argv: [String]) -> (script: Int?, command: String?) {
        guard let first = argv.first else { return (nil, nil) }
        let name = ExecShellMultiplexer.normalizedExecutable(first)
        guard ExecShellMultiplexer.isValidationShell(name) || name == "mksh" else { return (nil, nil) }
        if name == "cmd" {
            return (argv.count > 1 && !argv[1].hasPrefix("-") ? 1 : nil, nil)
        }
        if name == "powershell" || name == "pwsh" {
            var skipValue = false
            for index in argv.indices.dropFirst() {
                if skipValue {
                    skipValue = false
                    continue
                }
                let token = argv[index].trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                guard token != "-" else { return (nil, nil) }
                guard let key = token.wholeMatch(of: #/(?:([-–—―])\1?|\/)([a-z0-9?]+)/#)?.2 else {
                    return (index, nil)
                }
                let flag = String(key)
                if "file".hasPrefix(flag) {
                    return (index + 1 < argv.count && argv[index + 1] != "-" ? index + 1 : nil, nil)
                }
                if "command".hasPrefix(flag) || "encodedcommand".hasPrefix(flag) ||
                    ["ec", "commandwithargs", "cwa"].contains(flag) { return (nil, nil) }
                skipValue = ["ep", "if", "of", "wd", "ea", "configurationfile"].contains(flag) ||
                    [
                        ("executionpolicy", "ex"),
                        ("inputformat", "inp"),
                        ("outputformat", "o"),
                        ("windowstyle", "w"),
                        ("workingdirectory", "wo"),
                        ("configurationname", "config"),
                        ("custompipename", "cus"),
                        ("encodedarguments", "encodeda"),
                        ("settingsfile", "settings"),
                    ].contains { name, prefix in flag.hasPrefix(prefix) && name.hasPrefix(flag) }
            }
            return (nil, nil)
        }
        var index: Int?
        let match = self.findMatch(
            argv,
            flags: ExecShellWrapperParser.posixInlineFlags,
            allowCombinedC: true,
            visitScript: { index = $0 })
        return (index, match?.payload(in: argv))
    }

    static func findMatch(
        _ argv: [String],
        flags: Set<String>,
        allowCombinedC: Bool,
        visitScript: ((Int) -> Void)? = nil,
        visitOption: (String) -> Void = { _ in }) -> Match?
    {
        let longOptionPrefixEnd = allowCombinedC ? self.bashLongOptionPrefixEnd(argv) : 1
        var idx = 1
        while idx < argv.count {
            let rawToken = visitScript == nil ? argv[idx].trimmingCharacters(in: .whitespacesAndNewlines) : argv[idx]
            let token = idx < longOptionPrefixEnd && rawToken.hasPrefix("-") && !rawToken.hasPrefix("--")
                ? "-" + rawToken : rawToken
            if let visitScript {
                if token == "-" || token == "--" ||
                    (token == "+" && ["zsh", "ksh", "mksh"].contains(ExecCommandToken.basenameLower(argv[0])))
                {
                    if idx + 1 < argv.count { visitScript(idx + 1) }
                    return nil
                }
                if self.isPosixShortOption(token, containing: "s") || token.isEmpty { return nil }
            }
            if token.isEmpty {
                idx += 1
                continue
            }
            if token == "--" { break }
            visitOption(token)
            let comparableToken = allowCombinedC ? token : token.lowercased()
            if flags.contains(comparableToken) {
                return Match(valueTokenIndex: idx + 1, inlineCommand: nil)
            }
            if allowCombinedC, let combined = self.parseCombinedCommandFlag(token) {
                if let attachedCommand = combined.attachedCommand {
                    return Match(valueTokenIndex: idx, inlineCommand: attachedCommand)
                }
                return Match(
                    valueTokenIndex: idx + 1 + combined.separateValueCount,
                    inlineCommand: nil)
            }
            if allowCombinedC, !token.hasPrefix("-"), !token.hasPrefix("+") {
                visitScript?(idx)
                break
            }
            let combinedValueCount = allowCombinedC ? self.combinedSeparateValueOptionCount(token) : 0
            if combinedValueCount > 0 {
                idx += 1 + combinedValueCount
                continue
            }
            if allowCombinedC, self.posixShellOptionsWithSeparateValues.contains(token) {
                idx += 2
                continue
            }
            idx += 1
        }
        return nil
    }

    static func extractInlineCommand(
        _ argv: [String],
        flags: Set<String>,
        allowCombinedC: Bool) -> String?
    {
        self.findMatch(argv, flags: flags, allowCombinedC: allowCombinedC)?.payload(in: argv)
    }

    private static func parseCombinedCommandFlag(_ token: String) -> CombinedCommandFlag? {
        guard let optionChars = self.posixShortOptions(token),
              let commandFlagIndex = optionChars.firstIndex(of: "c")
        else {
            return nil
        }
        let suffix = String(optionChars.dropFirst(commandFlagIndex + 1))
        if !suffix.isEmpty,
           suffix.range(of: #"[^A-Za-z]"#, options: .regularExpression) != nil
        {
            return CombinedCommandFlag(attachedCommand: suffix, separateValueCount: 0)
        }
        let separateValueCount = optionChars.reduce(0) { count, char in
            count + ((char == "o" || char == "O") ? 1 : 0)
        }
        return CombinedCommandFlag(attachedCommand: nil, separateValueCount: separateValueCount)
    }

    private static func combinedSeparateValueOptionCount(_ token: String) -> Int {
        self.posixShortOptions(token, allowPlus: true)?.reduce(0) { count, char in
            count + ((char == "o" || char == "O") ? 1 : 0)
        } ?? 0
    }

    private static func isPosixShortOption(_ token: String, containing option: Character) -> Bool {
        self.posixShortOptions(token)?.contains(option) == true
    }

    private static func posixShortOptions(_ token: String, allowPlus: Bool = false) -> [Character]? {
        let chars = Array(token)
        guard chars.count >= 2, chars[0] == "-" || (allowPlus && chars[0] == "+"),
              !chars.dropFirst().contains("-") else { return nil }
        return Array(chars.dropFirst())
    }
}
