import DeviceCheck
import Foundation
import Testing
@testable import OpenClaw

struct PushRelayAppAttestKeyTests {
    @Test func `rejected App Attest keys are replaced on the next enrollment`() {
        #expect(PushRelayClient.isUnusableAppAttestKeyError(DCError(.invalidKey)))
        #expect(PushRelayClient.isUnusableAppAttestKeyError(DCError(.invalidInput)))
    }

    @Test func `temporary App Attest failures keep the existing key`() {
        #expect(!PushRelayClient.isUnusableAppAttestKeyError(DCError(.serverUnavailable)))
        #expect(!PushRelayClient.isUnusableAppAttestKeyError(DCError(.unknownSystemFailure)))
        #expect(!PushRelayClient.isUnusableAppAttestKeyError(DCError(.featureUnsupported)))
        #expect(!PushRelayClient.isUnusableAppAttestKeyError(URLError(.timedOut)))
    }
}
