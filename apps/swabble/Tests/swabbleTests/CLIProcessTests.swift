import Foundation
import Swabble
import XCTest

@available(macOS 26.0, *)
final class CLIProcessTests: XCTestCase {
    func testHelpWorksAtRootGroupAndLeafWithoutRunningTheCommand() throws {
        let executable = Bundle(for: Self.self).bundleURL.deletingLastPathComponent()
            .appendingPathComponent("swabble")
        let cases = [
            (["--help"], ["Usage: swabble", "transcribe", "mic"]),
            (["mic", "-h"], ["Usage: swabble mic", "list", "set"]),
            (["transcribe", "--help"], ["Usage: swabble transcribe <inputFile>", "--format", "--output", "txt|srt"]),
            (["health", "--help"], ["Usage: swabble health"]),
        ]
        for (arguments, expected) in cases {
            let process = Process()
            process.executableURL = executable
            process.arguments = arguments
            let output = Pipe()
            process.standardOutput = output
            process.standardError = FileHandle.nullDevice
            process.standardInput = FileHandle.nullDevice
            try process.run()
            let text = try XCTUnwrap(String(bytes: output.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8))
            process.waitUntilExit()
            XCTAssertEqual(process.terminationStatus, 0, arguments.joined(separator: " "))
            for fragment in expected {
                XCTAssertTrue(text.contains(fragment), "Missing \(fragment) for \(arguments)")
            }
            XCTAssertFalse(text.split(separator: "\n").contains("ok"), "Help must not run the health command")
        }
    }

    func testExecutableDispatchPreservesOptionsAndCommandErrors() throws {
        let executable = Bundle(for: Self.self).bundleURL.deletingLastPathComponent()
            .appendingPathComponent("swabble")
        XCTAssertTrue(FileManager.default.isExecutableFile(atPath: executable.path))
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }

        let hookOutput = directory.appendingPathComponent("hook-output.txt")
        let hookConfig = directory.appendingPathComponent("hook-config.json")
        var hookSettings = SwabbleConfig()
        hookSettings.hook.command = "/bin/sh"
        hookSettings.hook.args = ["-c", #"printf '%s\n' "$SWABBLE_TEXT" >> "$SWABBLE_TEST_OUTPUT""#]
        hookSettings.hook.env = ["SWABBLE_TEST_OUTPUT": hookOutput.path]
        try ConfigLoader.save(hookSettings, at: hookConfig)

        let config = directory.appendingPathComponent("config.json")
        let cases: [([String], Int32, String, String)] = [
            (["health"], 0, "ok\n", ""),
            (["test-hook", "hello world", "--config", hookConfig.path], 0, "hook invoked\n", ""),
            (["setup", "--config", config.path], 0, "wrote config to \(config.path)\n", ""),
            (["mic", "set", "37", "--config", config.path], 0, "saved device index 37\n", ""),
            (["unknown-command"], 1, "", "error: Unknown subcommand 'unknown-command' for command 'swabble'\n"),
            (["mic"], 1, "", "error: Command 'mic' requires a subcommand\n"),
        ]
        for (arguments, exitCode, expectedOutput, expectedError) in cases {
            let process = Process()
            process.executableURL = executable
            process.arguments = arguments
            process.currentDirectoryURL = directory
            process.environment = ["HOME": directory.path, "TMPDIR": directory.path, "PATH": "/usr/bin:/bin"]
            process.standardInput = FileHandle.nullDevice
            let output = Pipe()
            let error = Pipe()
            process.standardOutput = output
            process.standardError = error
            let completed = self.expectation(description: "swabble \(arguments.joined(separator: " ")) exits")
            process.terminationHandler = { _ in completed.fulfill() }
            try process.run()
            self.wait(for: [completed], timeout: 10)
            if process.isRunning {
                process.terminate()
            }
            process.waitUntilExit()
            XCTAssertEqual(process.terminationStatus, exitCode)
            XCTAssertEqual(
                String(decoding: output.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self),
                expectedOutput)
            XCTAssertEqual(
                String(decoding: error.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self),
                expectedError)
        }
        XCTAssertEqual(try ConfigLoader.load(at: config).audio.deviceIndex, 37)
        XCTAssertEqual(try String(contentsOf: hookOutput, encoding: .utf8), "hello world\n")
    }

    func testServeLeavesUnreadableConfigUntouched() throws {
        let executable = Bundle(for: Self.self).bundleURL.deletingLastPathComponent()
            .appendingPathComponent("swabble")
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }

        let config = directory.appendingPathComponent("config.json")
        let commands = ["/usr/bin/say", #"聲音 "quoted" \path"# + "\nnext"]
        for (profile, command) in commands.enumerated() {
            var settings = SwabbleConfig()
            settings.hook.command = command
            settings.hook.args = [command]
            try ConfigLoader.save(settings, at: config)
            let saved = try Data(contentsOf: config)
            var wrongSchema = try XCTUnwrap(JSONSerialization.jsonObject(with: saved) as? [String: Any])
            wrongSchema["hook"] = command
            let cases: [(String, Data)] = [
                ("missing brace", Data(saved.dropLast())),
                ("invalid UTF-8", Data([0xff]) + saved),
                ("array root", Data("[".utf8) + saved + Data("]".utf8)),
                ("scalar hook", try JSONSerialization.data(withJSONObject: wrongSchema)),
            ]
            for (name, edited) in cases {
                let context = "profile=\(profile), \(name)"
                try edited.write(to: config, options: .atomic)
                let process = Process()
                process.executableURL = executable
                process.arguments = ["serve", "--config", config.path]
                process.currentDirectoryURL = directory
                process.environment = ["HOME": directory.path, "TMPDIR": directory.path, "PATH": "/usr/bin:/bin"]
                process.standardInput = FileHandle.nullDevice
                process.standardOutput = FileHandle.nullDevice
                process.standardError = FileHandle.nullDevice
                let completed = self.expectation(description: "swabble serve exits: \(context)")
                process.terminationHandler = { _ in completed.fulfill() }
                try process.run()
                self.wait(for: [completed], timeout: 10)
                if process.isRunning {
                    process.terminate()
                }
                process.waitUntilExit()

                XCTAssertEqual(process.terminationStatus, 1, context)
                XCTAssertEqual(try Data(contentsOf: config), edited, context)
            }
        }
    }
}
