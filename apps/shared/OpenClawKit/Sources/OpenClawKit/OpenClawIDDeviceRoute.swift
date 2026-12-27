import Foundation

public enum OpenClawIDDeviceRouteError: LocalizedError, Sendable, Equatable {
    /// The person's sign-in ended and only a new sign-in restores it.
    case signInRequired
    /// The saved sign-in could not be renewed right now; a later check retries it.
    case renewalUnavailable
    /// This device has no saved verification for the claw.
    case trustUnavailable

    public var errorDescription: String? {
        switch self {
        case .signInRequired:
            "Your OpenClaw ID sign-in has ended. Sign in again to reconnect to your claw."
        case .renewalUnavailable:
            "OpenClaw ID can't be reached right now. OpenClaw keeps trying and reconnects when it can."
        case .trustUnavailable:
            "This device's saved connection to your claw is incomplete. Set up the connection again."
        }
    }
}

public enum OpenClawIDDeviceRoute {
    /// A Discovery session with this many seconds or fewer left is not used to re-read the claw.
    public static let minimumSessionLifetime: Int64 = 60

    /// Verifies the claw for this device. A node signs the descriptor read itself; otherwise
    /// `session` is asked for the person's Discovery session, which it may renew first. It throws
    /// when the session can't be had right now; nil means the sign-in ended.
    public static func refresh(
        hostname: String,
        discoveryOrigin: URL,
        peer: OpenClawIDNodeIdentity,
        admission: OpenClawIDAdmission,
        node: OpenClawIDNodeIdentity?,
        session: () async throws -> OpenClawIDDiscoverySession?,
        store: any OpenClawIDNodeTrustStore,
        http: any OpenClawIDNodeEnrollmentHTTP = OpenClawIDNodeEnrollmentURLSession(),
        now: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970) }) async throws
        -> OpenClawIDNodeTrustTarget
    {
        guard let previous = try await store.load(hostname: hostname) else {
            throw OpenClawIDDeviceRouteError.trustUnavailable
        }
        func gone(_ body: Data) throws -> Never {
            throw try OpenClawIDRetirementError.retired(.verify(
                response: body, hostname: hostname, discoveryOrigin: discoveryOrigin, previous: previous))
        }
        var response: Data?
        if let node {
            let path = "/v1/claws/\(previous.clawID)/node/descriptor"
            if let url = URL(string: path, relativeTo: discoveryOrigin)?.absoluteURL {
                var request = URLRequest(
                    url: url,
                    cachePolicy: .reloadIgnoringLocalCacheData,
                    timeoutInterval: NativeTimeouts.seconds("id.http", default: 15))
                request.httpMethod = "GET"
                try request.setValue(
                    OpenClawIDNodeEnrollmentClient.discoverySignature(
                        identity: node, method: "GET", path: path, body: Data(), now: now()),
                    forHTTPHeaderField: "openclaw-signature")
                let result = try await http.send(request)
                if result.status == 410 { try gone(result.body) }
                if (200...299).contains(result.status) { response = result.body }
            }
        }
        if response == nil {
            guard let session = try await session(),
                  session.expiresAt > now() + Self.minimumSessionLifetime
            else { throw OpenClawIDDeviceRouteError.signInRequired }
            do {
                response = try await OpenClawIDDiscoveryAccount(origin: discoveryOrigin, http: http, now: now)
                    .descriptorAndSnapshot(session, clawID: previous.clawID, gone: gone)
            } catch OpenClawIDNodeEnrollmentError.discoveryRejected(404) where admission == .member {
                throw OpenClawIDNodeEnrollmentError.notAdmitted
            }
        }
        try Task.checkCancellation()
        let assessment = try OpenClawIDNodeTrust.assessDevice(
            response: response!,
            hostname: hostname,
            pin: (previous.clawID, previous.rootFingerprint),
            discoveryOrigin: discoveryOrigin,
            listed: (peer.peerKey, admission),
            previous: previous,
            now: now())
        if let observation = assessment.observation {
            try await store.observe(hostname: hostname, state: observation)
        }
        let target = try assessment.verdict.get()
        try await store.commit(target)
        return target
    }
}
