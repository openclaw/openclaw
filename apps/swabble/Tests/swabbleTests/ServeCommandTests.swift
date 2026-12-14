import Foundation
import XCTest
@testable import Swabble
@testable import SwabbleCLI

@available(macOS 26.0, *)
@MainActor
final class ServeCommandTests: XCTestCase {
    func testSavedMicrophoneIndexSelectsThatInputDevice() {
        let devices = [
            AudioInputDevice(uid: "built-in", name: "Built-in Microphone"),
            AudioInputDevice(uid: "usb", name: "USB Microphone"),
        ]
        let logger = Logger(level: .error)
        let uid = { ServeCommand.inputDeviceUID(index: $0, devices: devices, logger: logger) }

        XCTAssertEqual(uid(1), "usb")
        XCTAssertEqual(uid(0), "built-in")
        XCTAssertNil(uid(-1), "unset index keeps the system default")
        XCTAssertNil(uid(2), "missing device falls back to the system default")
    }

    func testTranscriptStreamKeepsCooldownAndMeasuresStrippedText() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let output = directory.appendingPathComponent("hook-output.txt")

        var config = SwabbleConfig()
        config.transcripts.enabled = false
        config.hook.command = "/bin/sh"
        config.hook.args = ["-c", #"printf '%s\n' "$SWABBLE_TEXT" >> "$SWABBLE_TEST_OUTPUT""#]
        config.hook.env = ["SWABBLE_TEST_OUTPUT": output.path]
        config.hook.minCharacters = 6
        config.hook.cooldownSeconds = .greatestFiniteMagnitude

        let stream = AsyncStream<SpeechSegment> { continuation in
            for (text, isFinal) in [
                ("background speech", false),
                ("clawd tiny", false),
                ("clawd run me", false),
                ("clawd run next", true),
            ] {
                continuation.yield(SpeechSegment(text: text, isFinal: isFinal))
            }
            continuation.finish()
        }
        try await ServeCommand.consumeTranscripts(stream, config: config)

        XCTAssertEqual(try String(contentsOf: output, encoding: .utf8), "run me\n")
    }
}
