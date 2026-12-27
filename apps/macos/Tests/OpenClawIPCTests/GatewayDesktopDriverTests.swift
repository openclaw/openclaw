import Foundation
import Testing
@testable import OpenClaw

@MainActor
struct GatewayDesktopDriverTests {
    @Test(arguments: [false, true])
    func `only liveness EOF counts as a clean driver stop`(forced: Bool) async throws {
        let driver = GatewayDesktopDriver()
        let launch = CuaDriverProcessLaunch(
            executableURL: URL(fileURLWithPath: forced ? "/bin/sleep" : "/bin/cat"),
            arguments: forced ? ["10"] : [],
            environment: [:])
        _ = try driver.launch(launch) { _ in }
        defer { if driver.isRunning { driver.forceKill() } }
        #expect(!driver.stoppedCleanly)
        driver.closeLiveness()
        if forced { driver.forceKill() }
        let deadline = ContinuousClock.now + .seconds(2)
        while driver.isRunning, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(20))
        }
        #expect(!driver.isRunning)
        #expect(driver.stoppedCleanly == !forced)
    }
}
