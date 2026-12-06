import Foundation
import Testing
@testable import OpenClaw
@testable import OpenClawKit

@Suite(.testWaitLimit)
struct VoiceWakeInputRecoveryTests {
    @Test func `missing input recovers through the Core Audio observer only while listening is enabled`() async {
        let tests = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        let runner = tests.appendingPathComponent("Fixtures/VoiceWakeRecovery/run.sh")
        let result = await ShellExecutor.runDetailed(
            command: ["/bin/bash", runner.path],
            cwd: nil,
            env: ProcessInfo.processInfo.environment,
            timeout: 120)
        #expect(result.success, "\(result.stdout)\n\(result.stderr)\n\(result.errorMessage ?? "")")
    }
}
