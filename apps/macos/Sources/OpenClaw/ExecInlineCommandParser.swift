import Foundation

enum ExecShellMultiplexer {
    enum Policy {
        case allowlist
        case validation
    }

    static let posixShellNames: Set<String> = ["ash", "bash", "dash", "fish", "ksh", "sh", "zsh"]
    private static let shellNames = posixShellNames.union(["powershell", "pwsh"])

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
            let token = argv[index]
            let name = token.hasPrefix("--") ? String(token.dropFirst(2)) :
                token.hasPrefix("-") ? String(token.dropFirst()) : ""
            guard self.bashLongOptions.contains(name) else { break }
            index += name == "init-file" || name == "rcfile" ? 2 : 1
        }
        return index
    }

    static func posixLoginStartup(
        _ argv: [String],
        flags: Set<String>) -> (applies: Bool, scriptIndex: Int?, readsCommands: Bool)
    {
        let shell = ExecShellMultiplexer.normalizedExecutable(argv.first ?? "")
        var login = false
        var noProfile = false
        var interactive = false
        var fromStdin = false
        var informational = false
        var scriptIndex: Int?
        let match = self.findMatch(argv, flags: flags, allowCombinedC: true) { token, index in
            if token == "--" || token == "-" || (!token.hasPrefix("-") && !token.hasPrefix("+")) {
                scriptIndex = index + (token == "--" || token == "-" ? 1 : 0)
                return
            }
            if shell == "bash", token == "--noprofile" { noProfile = true }
            var switches = token
            var named = token
            if shell == "zsh" || shell == "ksh",
               !token.hasPrefix("--"), let option = token.firstIndex(of: "o")
            {
                switches = String(token[..<option])
                let value = token[token.index(after: option)...]
                if shell == "zsh" {
                    let name = value.isEmpty ? argv.dropFirst(index + 1).first ?? "" : String(value)
                    named = name.lowercased().filter { $0 != "-" && $0 != "_" }
                    named = token.hasPrefix("+") && named.hasPrefix("no") ? "--" + named.dropFirst(2)
                        : token.hasPrefix("-") ? "--" + named : ""
                }
                if !value.isEmpty, index + 1 < argv.count { scriptIndex = index + 1 }
            }
            fromStdin = fromStdin || named == "--stdin" || self.isPosixShortOption(switches, containing: "s")
            informational = informational || named == "--version" || named == "--help"
            login = login || named == "--login" || self.isPosixShortOption(switches, containing: "l")
            interactive = interactive || named == "--interactive" || self.isPosixShortOption(switches, containing: "i")
        }
        let script = match == nil && !fromStdin ? scriptIndex.flatMap { argv.indices.contains($0) ? $0 : nil } : nil
        return (login && !interactive && !noProfile, script, match == nil && script == nil && !informational)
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
        let match = self.findMatch(argv, flags: flags, allowCombinedC: true) { token, _ in
            if matchesStartupOption(token) {
                sawStartupOption = true
            }
        }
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

    static func findMatch(
        _ argv: [String],
        flags: Set<String>,
        allowCombinedC: Bool,
        visitOption: (String, Int) -> Void = { _, _ in }) -> Match?
    {
        let longOptionPrefixEnd = allowCombinedC ? self.bashLongOptionPrefixEnd(argv) : 1
        var idx = 1
        while idx < argv.count {
            let rawToken = allowCombinedC ? argv[idx] : argv[idx].trimmingCharacters(in: .whitespacesAndNewlines)
            let token = idx < longOptionPrefixEnd && rawToken.hasPrefix("-") && !rawToken.hasPrefix("--")
                ? "-" + rawToken : rawToken
            if !allowCombinedC, token.isEmpty {
                idx += 1
                continue
            }
            visitOption(token, idx)
            if token == "--" || (allowCombinedC && token == "-") { break }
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
        guard let match = self.findMatch(argv, flags: flags, allowCombinedC: allowCombinedC) else {
            return nil
        }
        if let inlineCommand = match.inlineCommand {
            return inlineCommand
        }
        let payload = match.valueTokenIndex < argv.count
            ? argv[match.valueTokenIndex]
            : ""
        return payload.isEmpty ? nil : payload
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
