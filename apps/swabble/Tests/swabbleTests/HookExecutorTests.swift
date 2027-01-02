import Foundation
import Swabble
import XCTest

final class HookExecutorTests: XCTestCase {
    func testHookFinishesAfterPrintingMoreThanAPipeHolds() async throws {
        for stream in ["stdout", "stderr"] {
            let marker = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            defer { try? FileManager.default.removeItem(at: marker) }

            var config = SwabbleConfig()
            config.hook.command = "/bin/sh"
            config.hook.args = ["-c", #"head -c 200000 /dev/zero > "/dev/$HOOK_STREAM" && touch "$HOOK_MARKER""#]
            config.hook.env = ["HOOK_STREAM": stream, "HOOK_MARKER": marker.path]
            try await HookExecutor(config: config).run(job: HookJob(text: "hello", timestamp: Date()))

            XCTAssertTrue(
                FileManager.default.fileExists(atPath: marker.path),
                "hook was stopped before it finished writing to \(stream)")
        }
    }
}
