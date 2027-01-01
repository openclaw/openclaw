import Foundation

enum ExecCommandToken {
    static func basenameLower(_ token: String) -> String {
        let trimmed = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        let normalized = trimmed.replacingOccurrences(of: "\\", with: "/")
        return normalized.split(separator: "/").last.map { String($0).lowercased() } ?? normalized.lowercased()
    }
}

enum ExecEnvInvocationUnwrapper {
    static let maxWrapperDepth = 4

    struct UnwrapResult {
        let command: [String]
        let usesModifiers: Bool
    }

    private static func isEnvAssignment(_ token: String) -> Bool {
        let pattern = #"^[A-Za-z_][A-Za-z0-9_]*=.*"#
        return token.range(of: pattern, options: .regularExpression) != nil
    }

    private static func consumeDispatchOption(
        _ command: [String],
        at idx: inout Int,
        needsAbsolute: inout Bool) -> Bool
    {
        var flags = command[idx].dropFirst()
        while let flag = flags.popFirst() {
            switch flag {
            case "i": needsAbsolute = true
            case "v", "0": continue
            case "P", "u", "S":
                if flags.isEmpty {
                    idx += 1
                    guard idx < command.count else { return false }
                    flags = command[idx][...]
                }
                guard !flags.isEmpty else { return false }
                if flag == "S" {
                    let payload = String(flags)
                    guard payload.range(of: #"[\\$#]|[^\S \t]"#, options: .regularExpression) == nil,
                          let commands = ExecCommandResolution.literalCommands(payload),
                          commands.count == 1, let assignments = commands.first, !assignments.isEmpty,
                          assignments.allSatisfy(self.isEnvAssignment)
                    else { return false }
                }
                needsAbsolute = needsAbsolute || flag != "u" || flags == "PATH"
                return true
            default: return false
            }
        }
        return true
    }

    static func unwrapWithMetadata(
        _ command: [String],
        skippingEmptyArguments: Bool = false,
        inspectingDispatch: Bool = false) -> UnwrapResult?
    {
        var idx = 1
        var expectsOptionValue = false
        var usesModifiers = false
        var needsAbsolute = false
        var options = true
        while idx < command.count {
            let token = command[idx].trimmingCharacters(in: .whitespacesAndNewlines)
            if inspectingDispatch, token != command[idx] { return nil }
            if token.isEmpty {
                guard skippingEmptyArguments else { return nil }
                idx += 1
                continue
            }
            if expectsOptionValue {
                expectsOptionValue = false
                usesModifiers = true
                idx += 1
                continue
            }
            if options, token == "-" || token == "--" {
                usesModifiers = usesModifiers || token == "-"
                idx += 1
                if inspectingDispatch {
                    options = false
                    needsAbsolute = needsAbsolute || token == "-"
                    continue
                }
                break
            }
            let assignment = inspectingDispatch
                ? (!options || !token.hasPrefix("-")) && token.contains("=") && !token.hasPrefix("=")
                : self.isEnvAssignment(token)
            if assignment {
                usesModifiers = true
                if inspectingDispatch {
                    options = false
                    needsAbsolute = needsAbsolute || token.hasPrefix("PATH=")
                }
                idx += 1
                continue
            }
            if options, token.hasPrefix("-") {
                if inspectingDispatch {
                    usesModifiers = true
                    if command.count == 2, token == "--help" || token == "--version" {
                        return UnwrapResult(command: [], usesModifiers: true)
                    }
                    guard self.consumeDispatchOption(command, at: &idx, needsAbsolute: &needsAbsolute) else {
                        return nil
                    }
                    idx += 1
                    continue
                }
                let lower = token.lowercased()
                let flag = lower.split(separator: "=", maxSplits: 1).first.map(String.init) ?? lower
                if ExecEnvOptions.withValue.contains(flag), !ExecEnvOptions.flagOnly.contains(flag) {
                    expectsOptionValue = !lower.contains("=")
                } else if !ExecEnvOptions.flagOnly.contains(flag),
                          !ExecEnvOptions.inlineValuePrefixes.contains(where: { lower.hasPrefix($0) })
                {
                    return nil
                }
                usesModifiers = true
                idx += 1
                continue
            }
            break
        }
        if inspectingDispatch {
            if idx == command.count { return UnwrapResult(command: [], usesModifiers: usesModifiers) }
            if needsAbsolute, !command[idx].hasPrefix("/") { return nil }
        }
        guard !expectsOptionValue,
              idx < command.count,
              skippingEmptyArguments || !command[idx].trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else { return nil }
        return UnwrapResult(command: Array(command[idx...]), usesModifiers: usesModifiers)
    }

    static func unwrapDispatchWrappersForResolution(_ command: [String]) -> [String] {
        var current = command
        for _ in 0..<self.maxWrapperDepth {
            guard let token = current.first?.trimmingCharacters(in: .whitespacesAndNewlines), !token.isEmpty else {
                break
            }
            guard ExecCommandToken.basenameLower(token) == "env" else {
                break
            }
            guard let unwrapped = unwrapWithMetadata(current) else {
                break
            }
            if unwrapped.usesModifiers {
                break
            }
            current = unwrapped.command
        }
        return current
    }
}
