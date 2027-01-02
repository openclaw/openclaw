import Foundation
import OpenClawKit
import Testing

@MainActor
struct InstanceIdentityTests {
    @Test func `a background read never waits for the main thread`() {
        let finished = DispatchSemaphore(value: 0)
        DispatchQueue.global().async {
            _ = (InstanceIdentity.platformString, InstanceIdentity.deviceFamily, InstanceIdentity.modelIdentifier)
            finished.signal()
        }
        #expect(finished.wait(timeout: .now() + 2) == .success)
    }
}
