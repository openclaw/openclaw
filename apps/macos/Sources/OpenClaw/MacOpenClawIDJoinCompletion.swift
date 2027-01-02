import Foundation

/// One owner for what a successful OpenClaw ID join means, whichever window finished it: the
/// claw becomes this Mac's Gateway and first-run setup is complete, so no setup window stays
/// open on a page that would pick a local Gateway. The primary connection must commit before
/// setup completes and the claw’s dashboard opens.
@MainActor
enum MacOpenClawIDJoinCompletion {
    static func finish(
        claw: String,
        markOnboardingComplete: @MainActor () -> Void = { OnboardingController.markComplete() },
        closeOnboarding: @MainActor () -> Void = { OnboardingController.shared.close() },
        selectPrimary: @MainActor (String) throws -> Void = { try Self.selectPrimary($0) },
        refreshEndpoint: @escaping @MainActor () async -> Void = { await GatewayEndpointStore.shared.refresh() },
        openDashboard: @escaping @MainActor () -> Void = { AppNavigationActions.openDashboard() })
        throws
    {
        try selectPrimary(claw)
        markOnboardingComplete()
        closeOnboarding()
        Task { @MainActor in
            await refreshEndpoint()
            openDashboard()
        }
    }

    /// Whether the primary connection is this Mac's OpenClaw ID claw. That claw owns its own AI
    /// and Gateway setup; a member key does not hold the operator.admin that setup needs.
    static func primaryIsJoinedClaw(
        mode: AppState.ConnectionMode,
        remoteUrl: String,
        serves: (URL) -> Bool = { MacOpenClawIDOperatorRoute.shared.serves($0) }) -> Bool
    {
        guard mode == .remote, let url = URL(string: remoteUrl) else { return false }
        return serves(url)
    }

    /// The primary connection's claw signed its own retirement, so retrying cannot reach it.
    static func primaryIsRetiredClaw(
        state: AppState = AppStateStore.shared,
        store: MacOpenClawIDDeviceStore = .shared) -> Bool
    {
        store.retirement() != nil && state.remoteTransport == .direct &&
            self.primaryIsJoinedClaw(mode: state.connectionMode, remoteUrl: state.remoteUrl)
    }

    /// The claw replaces this Mac's primary connection (Tailscale, token or SSH): its saved Gateway
    /// token and password are cleared in the same write, so they cannot bypass a revocation in
    /// OpenClaw ID. Tailscale itself is not touched.
    static func selectPrimary(_ claw: String, state: AppState = AppStateStore.shared) throws {
        guard let url = URL(string: "wss://\(claw)") else { throw URLError(.badURL) }
        try state.setPrimaryGateway(.direct(url: url, token: nil, password: nil, tlsFingerprint: nil))
    }

    /// Clears the primary connection if it is this claw. Another Gateway the person selected keeps
    /// its address and credentials.
    static func deselectPrimary(_ claw: String, state: AppState = AppStateStore.shared) throws {
        guard state.remoteTransport == .direct,
              self.primaryIsJoinedClaw(mode: state.connectionMode, remoteUrl: state.remoteUrl, serves: {
                  $0.host?.lowercased() == claw.lowercased()
              })
        else { return }
        try state.setPrimaryGateway(.clear)
    }
}
