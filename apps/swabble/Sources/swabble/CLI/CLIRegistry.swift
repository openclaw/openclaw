import Commander
import Foundation

@MainActor
protocol CLICommand: ParsableCommand {
    init(parsed: ParsedValues)
}

extension CLICommand {
    init(parsed _: ParsedValues) {
        self.init()
    }
}

@available(macOS 26.0, *)
@MainActor
enum CLIRegistry {
    @MainActor
    private enum Entry {
        case command(any CLICommand.Type)
        case group(String, String, [Entry])

        var name: String {
            switch self {
            case let .command(type): type.commandDescription.commandName ?? ""
            case let .group(name, _, _): name
            }
        }

        var descriptor: CommandDescriptor {
            switch self {
            case let .command(type):
                CommandDescriptor(
                    name: self.name,
                    abstract: type.commandDescription.abstract,
                    discussion: type.commandDescription.discussion,
                    signature: CommandSignature.describe(type.init()).withStandardRuntimeFlags())
            case let .group(name, abstract, children):
                CommandDescriptor(
                    name: name,
                    abstract: abstract,
                    discussion: nil,
                    signature: CommandSignature(),
                    subcommands: children.map(\.descriptor))
            }
        }
    }

    private static var entries: [Entry] {
        [
            .command(ServeCommand.self),
            .command(TranscribeCommand.self),
            .command(TestHookCommand.self),
            .group("mic", "Microphone management", [.command(MicList.self), .command(MicSet.self)]),
            .group("service", "launchd helper", [
                .command(ServiceInstall.self),
                .command(ServiceUninstall.self),
                .command(ServiceStatus.self),
            ]),
            .command(DoctorCommand.self),
            .command(SetupCommand.self),
            .command(HealthCommand.self),
            .command(TailLogCommand.self),
            .command(StartCommand.self),
            .command(StopCommand.self),
            .command(RestartCommand.self),
            .command(StatusCommand.self),
        ]
    }

    private static var root: Entry {
        .group("swabble", "Speech hook daemon", self.entries)
    }

    static var descriptors: [CommandDescriptor] {
        let descriptor = self.root.descriptor
        return [CommandDescriptor(
            name: descriptor.name,
            abstract: descriptor.abstract,
            discussion: "Local wake-word → SpeechTranscriber → hook",
            signature: CommandSignature().withStandardRuntimeFlags(),
            subcommands: descriptor.subcommands)]
    }

    private static func entry(at path: ArraySlice<String>) throws -> Entry {
        var entry = self.root
        for name in path {
            guard case let .group(_, _, children) = entry,
                  let child = children.first(where: { $0.name == name })
            else {
                throw CommanderProgramError.unknownSubcommand(command: entry.name, name: name)
            }
            entry = child
        }
        return entry
    }

    static func run(parsed: ParsedValues, path: [String]) async throws {
        let entry = try self.entry(at: path.dropFirst())
        guard case let .command(type) = entry else {
            throw CommanderProgramError.missingSubcommand(command: entry.name)
        }
        var command = type.init(parsed: parsed)
        try await command.run()
    }

    static func help(for arguments: ArraySlice<String>) -> String? {
        guard let flag = arguments.firstIndex(where: { $0 == "--help" || $0 == "-h" }),
              let entry = try? self.entry(at: arguments[..<flag]) else { return nil }
        let path = ([self.root.name] + arguments[..<flag]).joined(separator: " ")
        switch entry {
        case let .group(_, abstract, children):
            let commands = children.map { "  \($0.name)  \($0.descriptor.abstract)" }
            return (["Usage: \(path) <command>", abstract, "", "Commands:"] + commands +
                ["", "Run \(path) <command> --help for details."]).joined(separator: "\n")
        case let .command(type):
            let signature = CommandSignature.describe(type.init()).flattened()
            let args = signature.arguments.map { $0.isOptional ? "[\($0.label)]" : "<\($0.label)>" }
            let options = signature.options.map { "  \(self.names($0.names)) <value>  \($0.help ?? "")" } +
                signature.flags.map { "  \(self.names($0.names))  \($0.help ?? "")" }
            let usage = ([path] + args + (options.isEmpty ? [] : ["[options]"])).joined(separator: " ")
            var lines = ["Usage: \(usage)", type.commandDescription.abstract]
            if !args.isEmpty {
                lines += ["", "Arguments:"] + signature.arguments.map { "  \($0.label)  \($0.help ?? "")" }
            }
            if !options.isEmpty { lines += ["", "Options:"] + options }
            return lines.joined(separator: "\n")
        }
    }

    private static func names(_ names: [CommanderName]) -> String {
        names.compactMap { name -> String? in
            switch name {
            case let .long(value): "--\(value)"
            case let .short(value): "-\(value)"
            case .aliasLong, .aliasShort: nil
            }
        }.joined(separator: ", ")
    }
}
