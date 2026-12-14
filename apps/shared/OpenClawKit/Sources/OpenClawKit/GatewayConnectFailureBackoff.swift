import Foundation
import OpenClawProtocol

struct GatewayConnectFailureBackoff {
    private var milliseconds: Double = 500
    private var retryNotBefore: ContinuousClock.Instant?
    var recoveringFromKeepalive = false
    private var normalChallengeDeadline: ContinuousClock.Instant?
    private var silentChallengeRetryAt: ContinuousClock.Instant?

    func canBorrowCooldown(
        challengeSeconds: Double,
        handshakeSeconds: Double,
        pendingDeviceTokenRetry: Bool = false) -> Bool
    {
        // A readiness wake could abandon a borrowing handshake, so the one stored-device-token
        // retry never borrows; record() already gives that retry its own short delay.
        // Even a late nonce followed by a full handshake must fit the previous retry slot.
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
        // An on-time nonce never used the cooldown. For a late nonce, keep the old retry
        // time if transport then fails (including the unchanged overall handshake timeout).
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
        guard !Self.isCancellation(error) else { return }
        if let rejection = error as? GatewayConnectAuthError,
           rejection.isProtocolMismatch(supportedProtocols: supportedProtocols)
        {
            // A subsequent setup probe must receive the rejection, not time out
            // behind a transport backoff left by an incompatible handshake.
            self.reset()
            return
        }
        // Only the rejection that grants a device-token retry earns the short delay; a transport
        // failure while that retry stays pending backs off like any other.
        let grantsDeviceTokenRetry = pendingDeviceTokenRetry && error is GatewayConnectAuthError
        let delayMs = grantsDeviceTokenRetry ? min(self.milliseconds, 250) : self.milliseconds
        let normalRetry = now.advanced(by: .milliseconds(Int64(delayMs.rounded(.up))))
        if let silentChallengeRetryAt, !pendingDeviceTokenRetry, Self.isTransportLoss(error as NSError) {
            self.retryNotBefore = min(normalRetry, max(now.advanced(by: .milliseconds(500)), silentChallengeRetryAt))
        } else {
            self.retryNotBefore = normalRetry
        }
        self.milliseconds = min(self.milliseconds * 2, 30000)
    }

    mutating func reset() {
        self = Self()
    }

    /// A readiness wake restarts the delay. It does not end recovery from the same keepalive loss.
    mutating func resetDelay() {
        let recoveringFromKeepalive = self.recoveringFromKeepalive
        self = Self()
        self.recoveringFromKeepalive = recoveringFromKeepalive
    }

    private static func isTransportLoss(_ error: NSError) -> Bool {
        if error.domain == NSPOSIXErrorDomain {
            // URLSessionWebSocketTask reports a socket closed under a send or receive as ENOTCONN.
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
        // Node RPC frames stayed compatible across v3/v4. Operator chat surfaces require v4.
        if role == "node", clientMode == "node" {
            return GATEWAY_MIN_NODE_PROTOCOL_VERSION
        }
        return GATEWAY_MIN_PROTOCOL_VERSION
    }

    func waitForConnectFailureBackoff() async throws {
        guard let deadline = self.connectFailureBackoff.deadline else { return }
        // Delay inside the shared connect attempt so callers coalesce before a
        // socket is created instead of starting independent retry bursts.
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
            // A satisfied path cancels the delay, not the shared connection attempt.
            try Task.checkCancellation()
        }
        self.connectFailureBackoff.clear(deadline: deadline)
    }
}
