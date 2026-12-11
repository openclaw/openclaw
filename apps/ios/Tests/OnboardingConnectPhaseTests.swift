import OpenClawKit
import Testing
@testable import OpenClaw

struct OnboardingConnectPhaseTests {
    @Test func `previous error remains visible while reconnecting`() {
        let problem = GatewayConnectionProblem(
            kind: .timeout,
            owner: .network,
            title: "Connection timed out",
            message: "The gateway did not respond before the connection timed out.",
            retryable: true,
            pauseReconnect: false)

        let phase = OnboardingConnectPhase.resolve(
            problem: problem,
            connectingDetail: "Reconnecting…",
            localFailure: nil,
            retryableFailure: nil)

        #expect(phase == .failed(problem))
    }

    @Test func `reconnect progress shows when no error remains`() {
        let phase = OnboardingConnectPhase.resolve(
            problem: nil,
            connectingDetail: "Reconnecting…",
            localFailure: nil,
            retryableFailure: nil)

        #expect(phase == .connecting(detail: "Reconnecting…"))
    }

    @Test func `local failure keeps precedence over reconnect progress`() {
        let phase = OnboardingConnectPhase.resolve(
            problem: nil,
            connectingDetail: "Reconnecting…",
            localFailure: "No connection to retry.",
            retryableFailure: nil)

        #expect(phase == .failedStatus(message: "No connection to retry.", allowsRetry: false))
    }

    @Test func `first pairing retry respects cooldown`() {
        let now = ContinuousClock.now
        let target = OnboardingPairingRetrySchedule.Target.discovered(stableID: "gateway")
        let first = OnboardingPairingRetrySchedule(target: target, gatewayGeneration: 0, lastAttempt: nil)
        #expect(first.deadline(startingAt: now) == now.advanced(by: .seconds(2)))

        let next = OnboardingPairingRetrySchedule(target: target, gatewayGeneration: 0, lastAttempt: now)
        #expect(next.deadline(startingAt: now.advanced(by: .seconds(3))) == now.advanced(by: .seconds(6)))
    }

    @Test func `pairing retry invalidates on target change`() {
        let now = ContinuousClock.now
        let target = OnboardingPairingRetrySchedule.Target.manual(stableID: "gateway", useTLS: true)
        let schedule = OnboardingPairingRetrySchedule(target: target, gatewayGeneration: 1, lastAttempt: now)
        let newGeneration = OnboardingPairingRetrySchedule(target: target, gatewayGeneration: 2, lastAttempt: now)
        let newRoute = OnboardingPairingRetrySchedule(
            target: .manual(stableID: "gateway", useTLS: false),
            gatewayGeneration: 1,
            lastAttempt: now)
        #expect(schedule != newGeneration)
        #expect(schedule != newRoute)
    }
}
