import Foundation
import OpenClawProtocol

struct GatewayConnectFailureBackoff {
    private var milliseconds: Double = 500
    private var retryNotBefore: ContinuousClock.Instant?
    var recoveringFromKeepalive = false
    private var wasAnswered = false
    private var normalChallengeDeadline: ContinuousClock.Instant?
    private var silentChallengeRetryAt: ContinuousClock.Instant?
    var restartAnnounced = false
    private var restartingSince: ContinuousClock.Instant?

    func canBorrowCooldown(
        challengeSeconds: Double,
        handshakeSeconds: Double,
        pendingDeviceTokenRetry: Bool = false) -> Bool
    {
        !pendingDeviceTokenRetry && self.recoveringFromKeepalive && handshakeSeconds > challengeSeconds &&
            self.milliseconds / 1000 >= handshakeSeconds
    }

    func isBorrowingCooldown(now: ContinuousClock.Instant = .now) -> Bool {
        guard let normalChallengeDeadline, self.silentChallengeRetryAt != nil else { return false }
        return now >= normalChallengeDeadline
    }

    mutating func beginChallenge(
        timeoutSeconds: Double,
        handshakeTimeoutSeconds: Double,
        allowBorrowing: Bool = true,
        now: ContinuousClock.Instant = .now) -> Double
    {
        guard allowBorrowing,
              self.canBorrowCooldown(challengeSeconds: timeoutSeconds, handshakeSeconds: handshakeTimeoutSeconds)
        else { return timeoutSeconds }
        let delaySeconds = self.milliseconds / 1000
        self.normalChallengeDeadline = now.advanced(by: .seconds(timeoutSeconds))
        self.silentChallengeRetryAt = now.advanced(by: .seconds(timeoutSeconds + delaySeconds))
        return handshakeTimeoutSeconds
    }

    mutating func receivedChallenge(now: ContinuousClock.Instant = .now) {
        self.wasAnswered = true
        if let normalChallengeDeadline, now <= normalChallengeDeadline { self.silentChallengeRetryAt = nil }
    }

    var deadline: ContinuousClock.Instant? {
        self.retryNotBefore
    }

    mutating func clear(deadline: ContinuousClock.Instant) {
        if self.retryNotBefore == deadline {
            self.retryNotBefore = nil
        }
    }

    mutating func record(
        error: Error,
        pendingDeviceTokenRetry: Bool,
        supportedProtocols: ClosedRange<Int>,
        now: ContinuousClock.Instant = .now)
    {
        let silentChallengeRetryAt = self.silentChallengeRetryAt
        self.silentChallengeRetryAt = nil
        self.normalChallengeDeadline = nil
        let isUnreachable = !self.recoveringFromKeepalive && !self.wasAnswered &&
            Self.isTransportLoss(error as NSError)
        self.wasAnswered = false
        guard !Self.isCancellation(error) else { return }
        if let rejection = error as? GatewayConnectAuthError,
           rejection.isProtocolMismatch(supportedProtocols: supportedProtocols)
        {
            self.reset()
            return
        }
        if self.restartAnnounced {
            self.restartAnnounced = false
            self.restartingSince = now
        }
        if Self.isUnavailableDuringRestart(error), let interval = self.restartRetryInterval(now: now) {
            let requestedMs = (error as? GatewayConnectAuthError)?.retryAfterMs ?? 0
            let pause = max(interval, .milliseconds(min(max(requestedMs, 0), 30000)))
            self.retryNotBefore = now.advanced(by: pause * Double.random(in: 1...1.2))
            return
        }
        let delayMs = min(self.milliseconds, pendingDeviceTokenRetry ? 250 : isUnreachable ? 5000 : 30000)
        let normalRetry = now.advanced(by: .milliseconds(Int64(delayMs.rounded(.up))))
        if let silentChallengeRetryAt, !pendingDeviceTokenRetry, Self.isTransportLoss(error as NSError) {
            self.retryNotBefore = min(normalRetry, max(now.advanced(by: .milliseconds(500)), silentChallengeRetryAt))
        } else {
            self.retryNotBefore = normalRetry
        }
        self.milliseconds = min(self.milliseconds * 2, 30000)
    }

    private func restartRetryInterval(now: ContinuousClock.Instant) -> Duration? {
        guard let elapsed = self.restartingSince?.duration(to: now), elapsed < .seconds(90) else { return nil }
        if elapsed < .seconds(10) { return .milliseconds(200) }
        return elapsed < .seconds(35) ? .milliseconds(500) : .milliseconds(1500)
    }

    mutating func reset() {
        self = Self()
    }

    mutating func resetDelay() {
        let previous = self
        self = Self()
        self.recoveringFromKeepalive = previous.recoveringFromKeepalive
        self.restartAnnounced = previous.restartAnnounced
        self.restartingSince = previous.restartingSince
    }

    private static func isUnavailableDuringRestart(_ error: Error) -> Bool {
        guard let rejection = error as? GatewayConnectAuthError else { return true }
        return rejection.detailsReason == "startup-sidecars" || rejection.detailsReason == "gateway-restarting"
    }

    private static func isTransportLoss(_ error: NSError) -> Bool {
        if error.domain == NSPOSIXErrorDomain {
            return error.code == Int(POSIXErrorCode.ECONNRESET.rawValue) ||
                error.code == Int(POSIXErrorCode.ENOTCONN.rawValue)
        }
        guard error.domain == NSURLErrorDomain else { return false }
        switch URLError.Code(rawValue: error.code) {
        case .timedOut, .networkConnectionLost, .notConnectedToInternet, .cannotConnectToHost,
             .cannotFindHost, .dnsLookupFailed: return true
        default: return false
        }
    }

    private static func isCancellation(_ error: Error) -> Bool {
        if error is CancellationError { return true }
        let nsError = error as NSError
        return nsError.domain == NSURLErrorDomain &&
            nsError.code == URLError.Code.cancelled.rawValue
    }
}

extension GatewayChannelActor {
    nonisolated static func minimumProtocolVersion(role: String, clientMode: String) -> Int {
        if role == "node", clientMode == "node" {
            return GATEWAY_MIN_NODE_PROTOCOL_VERSION
        }
        return GATEWAY_MIN_PROTOCOL_VERSION
    }

    func waitForConnectFailureBackoff() async throws {
        guard let deadline = self.connectFailureBackoff.deadline else { return }
        let wait = Task {
            #if DEBUG
            if let testConnectFailureBackoffWaitHandler = self.testConnectFailureBackoffWaitHandler {
                try await testConnectFailureBackoffWaitHandler()
                return
            }
            #endif
            let clock = ContinuousClock()
            if clock.now < deadline {
                #if DEBUG
                try await self.testRecoverySleep(clock.now.duration(to: deadline))
                #else
                try await clock.sleep(until: deadline)
                #endif
            }
        }
        self.connectFailureBackoffWaitTask = wait
        defer { self.connectFailureBackoffWaitTask = nil }
        do {
            try await withTaskCancellationHandler { try await wait.value } onCancel: { wait.cancel() }
        } catch is CancellationError {
            try Task.checkCancellation()
        }
        self.connectFailureBackoff.clear(deadline: deadline)
    }
}
