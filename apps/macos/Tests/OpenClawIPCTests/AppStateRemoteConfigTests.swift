import Foundation
import OpenClawKit
import Testing
@testable import OpenClaw

private struct StoredGatewayPreference {
    let stableID: String?
    let routeBinding: String?
}

private func captureGatewayPreference() -> StoredGatewayPreference {
    StoredGatewayPreference(
        stableID: GatewayDiscoveryPreferences.preferredStableID(),
        routeBinding: GatewayDiscoveryPreferences.preferredRouteBinding())
}

private func restoreGatewayPreference(_ preference: StoredGatewayPreference) {
    GatewayDiscoveryPreferences.setPreferredStableID(
        preference.stableID,
        routeBinding: preference.routeBinding)
}

private actor GatewayConfigReadGate {
    private var started = false
    private var startWaiters: [CheckedContinuation<Void, Never>] = []
    private var releaseWaiter: CheckedContinuation<Void, Never>?

    func suspendRead() async {
        self.started = true
        for waiter in self.startWaiters {
            waiter.resume()
        }
        self.startWaiters.removeAll()
        await withCheckedContinuation { continuation in
            self.releaseWaiter = continuation
        }
    }

    func waitUntilStarted() async {
        guard !self.started else { return }
        await withCheckedContinuation { continuation in
            self.startWaiters.append(continuation)
        }
    }

    func release() {
        self.releaseWaiter?.resume()
        self.releaseWaiter = nil
    }
}

@Suite(.serialized)
@MainActor
struct AppStateRemoteConfigTests {
    @Test
    func `settings stored by the previous stable release carry an explicit Phase sounds opt-out to the chimes`() async {
        // The previous stable release stored no chime keys. A user who explicitly turned Phase sounds
        // off inherits off for all three chimes, independently of later Phase sounds edits.
        await TestIsolation.withIsolatedState(defaults: [
            talkPhaseSoundsEnabledKey: false,
            TalkChimePlayer.startPreferenceKey: nil,
            TalkChimePlayer.endPreferenceKey: nil,
            TalkChimePlayer.replyPreferenceKey: nil,
        ]) {
            let state = AppState(preview: true)
            #expect(!state.talkPhaseSoundsEnabled)
            #expect(!state.talkStartChimeEnabled)
            #expect(!state.talkEndChimeEnabled)
            #expect(!state.talkReplyChimeEnabled)
            #expect(AppDefaults.standard.object(forKey: talkPhaseSoundsEnabledKey) as? Bool == false)
            #expect(AppDefaults.standard.object(forKey: TalkChimePlayer.startPreferenceKey) as? Bool == false)
            #expect(AppDefaults.standard.object(forKey: TalkChimePlayer.endPreferenceKey) as? Bool == false)
            #expect(AppDefaults.standard.object(forKey: TalkChimePlayer.replyPreferenceKey) as? Bool == false)
        }
    }

    @Test
    func `first-load chime defaults stay independent of later Phase sounds changes`() async {
        await TestIsolation.withIsolatedState(defaults: [
            talkPhaseSoundsEnabledKey: nil,
            TalkChimePlayer.startPreferenceKey: nil,
            TalkChimePlayer.endPreferenceKey: nil,
            TalkChimePlayer.replyPreferenceKey: nil,
        ]) {
            let state = AppState(preview: true)
            #expect(state.talkPhaseSoundsEnabled)
            #expect(state.talkStartChimeEnabled)
            #expect(state.talkEndChimeEnabled)
            #expect(state.talkReplyChimeEnabled)
            AppDefaults.standard.set(false, forKey: talkPhaseSoundsEnabledKey)
            let restored = AppState(preview: true)
            #expect(!restored.talkPhaseSoundsEnabled)
            #expect(restored.talkStartChimeEnabled)
            #expect(restored.talkEndChimeEnabled)
            #expect(restored.talkReplyChimeEnabled)
        }
    }

    @Test
    func `July discovery preference remains readable`() async {
        await TestIsolation.withIsolatedState(defaults: ["gateway.preferredStableID": "gateway-july"]) {
            #expect(GatewayDiscoveryPreferences.preferredStableID() == "gateway-july")
        }
    }

    @Test
    func `config fingerprint ignores writer bookkeeping metadata`() {
        let base: [String: Any] = [
            "gateway": ["mode": "local"],
        ]
        let touched: [String: Any] = [
            "gateway": ["mode": "local"],
            "meta": [
                "lastTouchedAt": "2026-07-13T09:12:53Z",
                "lastTouchedVersion": "2026.7.2",
            ],
        ]
        let changed: [String: Any] = [
            "gateway": ["mode": "remote"],
            "meta": [
                "lastTouchedAt": "2026-07-13T09:13:25Z",
                "lastTouchedVersion": "2026.7.2",
            ],
        ]

        #expect(AppState.configFingerprint(base) == AppState.configFingerprint(touched))
        #expect(AppState.configFingerprint(base) != AppState.configFingerprint(changed))
    }

    @Test
    func `route edit during config read fails the source snapshot closed`() async {
        let configPath = TestIsolation.tempConfigPath()
        await TestIsolation.withIsolatedState(
            env: ["OPENCLAW_CONFIG_PATH": configPath],
            defaults: [connectionModeKey: AppState.ConnectionMode.remote.rawValue])
        {
            #expect(OpenClawConfigFile.saveDict([
                "gateway": [
                    "mode": "remote",
                    "remote": [
                        "transport": "direct",
                        "url": "wss://gateway-a.example.test",
                        "token": "route-a-token",
                    ],
                ],
            ]))
            let state = AppState(preview: true)
            let gate = GatewayConfigReadGate()

            let read = Task {
                try await GatewayEndpointStore._testLiveSourceSnapshot(
                    state: state,
                    beforeConfigRead: { await gate.suspendRead() })
            }
            await gate.waitUntilStarted()
            state.remoteUrl = "wss://gateway-b.example.test"
            await gate.release()

            await #expect(throws: CancellationError.self) {
                try await read.value
            }
        }
    }

    @Test
    func `unbound discovery selection cannot inherit a prior route binding`() {
        let previousGatewayPreference = captureGatewayPreference()
        defer { restoreGatewayPreference(previousGatewayPreference) }
        GatewayDiscoveryPreferences.setPreferredStableID(
            "gateway-a",
            routeBinding: "remote:direct:wss://gateway-a.example.test:443")

        GatewayDiscoveryPreferences.setPreferredStableID("gateway-b")

        #expect(GatewayDiscoveryPreferences.preferredStableID() == "gateway-b")
        #expect(GatewayDiscoveryPreferences.preferredRouteBinding() == nil)
    }

    @Test
    func `invalid remote drafts cannot be persisted for a configured gateway probe`() {
        let base = AppState.GatewayConfigSyncDraft(
            connectionMode: .remote,
            remoteTransport: .direct,
            remoteTarget: "",
            remoteIdentity: "",
            remoteUrl: "not a gateway URL",
            remoteToken: "",
            dirtyFields: [])

        #expect(!AppState.gatewayDraftCanPersist(base))
        #expect(AppState.gatewayDraftCanPersist(.init(
            connectionMode: .remote,
            remoteTransport: .direct,
            remoteTarget: "",
            remoteIdentity: "",
            remoteUrl: "wss://gateway.example.test",
            remoteToken: "",
            dirtyFields: [])))
        #expect(!AppState.gatewayDraftCanPersist(.init(
            connectionMode: .remote,
            remoteTransport: .ssh,
            remoteTarget: "",
            remoteIdentity: "",
            remoteUrl: "ws://127.0.0.1:18789",
            remoteToken: "",
            dirtyFields: [])))
    }

    @Test
    func `invalid remote edit retires the prior canonical gateway route`() async {
        let configPath = TestIsolation.tempConfigPath()
        await TestIsolation.withIsolatedState(
            env: ["OPENCLAW_CONFIG_PATH": configPath],
            defaults: [connectionModeKey: AppState.ConnectionMode.remote.rawValue])
        {
            #expect(OpenClawConfigFile.saveDict([
                "gateway": [
                    "mode": "remote",
                    "remote": [
                        "transport": "ssh",
                        "url": "ws://127.0.0.1:18789",
                        "sshTarget": "alice@gateway-a.example.test",
                    ],
                ],
            ]))
            let state = AppState(preview: true)
            state._testEnableGatewayConfigSync()

            state.remoteTarget = ""
            #expect(!state.gatewayConfigIsCurrentForRouting)
            await state._testAwaitGatewayConfigSync()

            #expect(!state.gatewayConfigIsCurrentForRouting)
            let persisted = CommandResolver.connectionSettings()
            #expect(persisted.target == "alice@gateway-a.example.test")
            #expect(GatewayEndpointStore.effectiveSourceMode(
                appMode: .remote,
                configMode: .remote,
                configIsCurrent: state.gatewayConfigIsCurrentForRouting) == .unconfigured)
        }
    }

    @Test
    func `remote identity edit updates canonical SSH config before routing resumes`() async {
        let configPath = TestIsolation.tempConfigPath()
        await TestIsolation.withIsolatedState(
            env: ["OPENCLAW_CONFIG_PATH": configPath],
            defaults: [connectionModeKey: AppState.ConnectionMode.remote.rawValue])
        {
            #expect(OpenClawConfigFile.saveDict([
                "gateway": [
                    "mode": "remote",
                    "remote": [
                        "transport": "ssh",
                        "url": "ws://127.0.0.1:18789",
                        "sshTarget": "alice@gateway.example.test",
                        "sshIdentity": "/tmp/old-identity",
                    ],
                ],
            ]))
            let state = AppState(preview: true)
            state._testEnableGatewayConfigSync()

            state.remoteIdentity = " /tmp/new-identity "
            #expect(!state.gatewayConfigIsCurrentForRouting)
            await state._testAwaitGatewayConfigSync()

            #expect(state.gatewayConfigIsCurrentForRouting)
            let persisted = CommandResolver.connectionSettings()
            #expect(persisted.identity == "/tmp/new-identity")
            let remote = (OpenClawConfigFile.loadDict()["gateway"] as? [String: Any])?["remote"]
                as? [String: Any]
            #expect(remote?["sshIdentity"] as? String == "/tmp/new-identity")
        }
    }

    @Test(arguments: [nil, "wss://previous.example.test"] as [String?])
    func `incomplete direct URL edits survive sync until completed`(savedURL: String?) async {
        let configPath = TestIsolation.tempConfigPath()
        await TestIsolation.withIsolatedState(env: ["OPENCLAW_CONFIG_PATH": configPath]) {
            var remote: [String: Any] = ["transport": "direct"]
            remote["url"] = savedURL
            #expect(OpenClawConfigFile.saveDict(["gateway": ["mode": "remote", "remote": remote]]))
            let state = AppState(preview: true)
            state._testEnableGatewayConfigSync()

            for draft in ["w", "ws", "wss", "wss:", "wss:/", "wss://"] {
                state.remoteUrl = draft
                await state._testAwaitGatewayConfigSync()

                #expect(state.remoteUrl == draft)
                #expect(state._testDirtyGatewayConfigFields == ["gateway.remote.url"])
                #expect(!state.gatewayConfigIsCurrentForRouting)
                #expect(GatewayRemoteConfig.resolveUrlString(root: OpenClawConfigFile.loadDict()) == savedURL)
            }

            state.remoteUrl += "gateway.example.test"
            await state._testAwaitGatewayConfigSync()
            #expect(state.remoteUrl == "wss://gateway.example.test")
            #expect(state._testDirtyGatewayConfigFields.isEmpty)
            #expect(state.gatewayConfigIsCurrentForRouting)
            #expect(GatewayRemoteConfig.resolveUrlString(root: OpenClawConfigFile.loadDict()) == state.remoteUrl)
        }
    }

    @Test
    func `incomplete direct URL retains ownership across external config edits`() async {
        let configPath = TestIsolation.tempConfigPath()
        await TestIsolation.withIsolatedState(env: ["OPENCLAW_CONFIG_PATH": configPath]) {
            var remote = ["transport": "direct", "url": "wss://previous.example.test", "token": "old-token"]
            #expect(OpenClawConfigFile.saveDict(["gateway": ["mode": "remote", "remote": remote]]))
            let state = AppState(preview: true)
            state._testEnableGatewayConfigSync()
            state.remoteUrl = "wss://"
            await state._testAwaitGatewayConfigSync()

            remote["token"] = "new-token"
            var externalRoot = OpenClawConfigFile.loadDict()
            var externalGateway = externalRoot["gateway"] as? [String: Any] ?? [:]
            externalGateway["remote"] = remote
            externalRoot["gateway"] = externalGateway
            #expect(OpenClawConfigFile.saveDict(externalRoot))
            state.applyConfigFromDisk()
            #expect(state.remoteUrl == "wss://")
            #expect(state.remoteToken == "new-token")
            #expect(state.gatewayConfigConflict == nil)

            remote["url"] = "wss://external.example.test"
            externalRoot = OpenClawConfigFile.loadDict()
            externalGateway = externalRoot["gateway"] as? [String: Any] ?? [:]
            externalGateway["remote"] = remote
            externalRoot["gateway"] = externalGateway
            #expect(OpenClawConfigFile.saveDict(externalRoot))
            state.applyConfigFromDisk()
            #expect(state.remoteUrl == "wss://")
            #expect(state._testConflictedGatewayConfigFields == ["gateway.remote.url"])
            #expect(!state.keepGatewayConfigEdits())
            #expect(GatewayRemoteConfig.resolveUrlString(root: OpenClawConfigFile.loadDict()) == remote["url"])
            #expect(state.useFileGatewayConfigConflict())
            #expect(state.remoteUrl == remote["url"])
            #expect(state._testDirtyGatewayConfigFields.isEmpty)
            #expect(state.gatewayConfigIsCurrentForRouting)
        }
    }

    @Test
    func `successful gateway config sync clears dirty fields`() async {
        let configPath = TestIsolation.tempConfigPath()
        await TestIsolation.withIsolatedState(env: ["OPENCLAW_CONFIG_PATH": configPath]) {
            #expect(OpenClawConfigFile.saveDict([
                "gateway": [
                    "mode": "remote",
                    "remote": [
                        "transport": "direct",
                        "url": "wss://gateway.example.test",
                        "token": "disk-token",
                    ],
                ],
            ]))
            let state = AppState(preview: true)
            state._testEnableGatewayConfigSync()

            state.remoteToken = "app-token"
            #expect(state.remoteTokenDirty)
            await state._testAwaitGatewayConfigSync()

            #expect(!state.remoteTokenDirty)
            #expect(state._testDirtyGatewayConfigFields.isEmpty)
            #expect(state.gatewayConfigIsCurrentForRouting)
            let remote = (OpenClawConfigFile.loadDict()["gateway"] as? [String: Any])?["remote"]
                as? [String: Any]
            #expect(remote?["token"] as? String == "app-token")

            state.remoteToken = " app-token "
            #expect(state.remoteTokenDirty)
            await state._testAwaitGatewayConfigSync()
            #expect(!state.remoteTokenDirty)
        }
    }

    @Test(arguments: [false, true], [false, true])
    func `primary replacement retires the previous gateway credentials`(
        promoteProfile: Bool,
        storedTokenIsReference: Bool) async throws
    {
        let configPath = TestIsolation.tempConfigPath()
        defer { try? FileManager.default.removeItem(atPath: configPath) }
        try await TestIsolation.withIsolatedState(env: ["OPENCLAW_CONFIG_PATH": configPath]) {
            let priorToken: Any = storedTokenIsReference
                ? ["$secretRef": "gateway-a-token"]
                : "gateway-a-token"
            #expect(OpenClawConfigFile.saveDict([
                "gateway": [
                    "mode": "remote",
                    "remote": [
                        "transport": "direct",
                        "url": "wss://gateway-a.example.test",
                        "token": priorToken,
                        "password": "gateway-a-password",
                        "tlsFingerprint": String(repeating: "b", count: 64),
                    ],
                ],
            ]))
            let state = AppState(preview: true)
            state._testEnableGatewayConfigSync()
            let nextURL = try #require(URL(string: "wss://gateway-b.example.test:443"))
            let expectedURL = try #require(URL(string: promoteProfile
                    ? "wss://gateway-b.example.test:443"
                    : "wss://gateway-b.example.test"))
            let adapter = DashboardPrimaryGatewayAdapter(
                state: state,
                endpoint: { _ in
                    GatewayConnection.EndpointSnapshot(
                        config: (url: nextURL, token: "gateway-b-token", password: nil),
                        routeAuthority: nil)
                })

            if promoteProfile {
                try await adapter.apply(profileID: "gateway-b")
            } else {
                try adapter.apply(link: GatewayConnectDeepLink(
                    host: "gateway-b.example.test",
                    port: 443,
                    tls: true,
                    bootstrapToken: nil,
                    token: nil,
                    password: nil))
            }
            await state._testAwaitGatewayConfigSync()

            let persisted = OpenClawConfigFile.loadDict()
            #expect(GatewayRemoteConfig.resolveGatewayUrl(root: persisted) == expectedURL)
            #expect(GatewayRemoteConfig.resolveTokenString(root: persisted) ==
                (promoteProfile ? "gateway-b-token" : nil))
            if !promoteProfile {
                let remote = (persisted["gateway"] as? [String: Any])?["remote"] as? [String: Any]
                #expect(remote?["token"] == nil)
            }
            #expect(GatewayRemoteConfig.resolvePasswordString(root: persisted) == nil)
            #expect(GatewayEndpointStore.resolveGatewayCredential(
                .password,
                isRemote: true,
                root: persisted,
                env: [:]) == nil)
            #expect(GatewayRemoteConfig.resolveTLSFingerprint(root: persisted) == nil)
            #expect(state.connectionMode == .remote)
            #expect(state.remoteTransport == .direct)
            #expect(state.remoteUrl == expectedURL.absoluteString)
            #expect(state.remoteToken == (promoteProfile ? "gateway-b-token" : ""))
            #expect(!state.remoteTokenUnsupported)
            #expect(state.gatewayConfigIsCurrentForRouting)
        }
    }

    @Test(arguments: ["save", "invalid-pin", "expired"])
    func `rejected primary replacement preserves the canonical connection without a rollback write`(
        failure: String) async throws
    {
        let configPath = TestIsolation.tempConfigPath()
        defer { try? FileManager.default.removeItem(atPath: configPath) }
        try await TestIsolation.withIsolatedState(env: ["OPENCLAW_CONFIG_PATH": configPath]) {
            #expect(OpenClawConfigFile.saveDict([
                "gateway": [
                    "mode": "remote",
                    "remote": [
                        "transport": "direct",
                        "url": "wss://gateway-a.example.test",
                        "token": ["$secretRef": "gateway-a-token"],
                        "password": "gateway-a-password",
                    ],
                ],
            ]))
            let original = OpenClawConfigFile.loadDict()
            var saveAttempts = 0
            let state = AppState(preview: true, gatewayConfigSaver: { _, _ in
                saveAttempts += 1
                return false
            })
            state._testEnableGatewayConfigSync()
            let adapter = DashboardPrimaryGatewayAdapter(state: state)
            let link = GatewayConnectDeepLink(
                host: "gateway-b.example.test",
                port: 443,
                tls: true,
                tlsFingerprintSha256: failure == "invalid-pin" ? "invalid-pin" : nil,
                expiresAtMs: failure == "expired" ? 1 : nil,
                bootstrapToken: nil,
                token: "gateway-b-token",
                password: nil)

            #expect(throws: Error.self) {
                try adapter.apply(link: link)
            }
            await state._testAwaitGatewayConfigSync()

            #expect(saveAttempts == (failure == "save" ? 1 : 0))
            #expect(NSDictionary(dictionary: OpenClawConfigFile.loadDict()).isEqual(to: original))
            #expect(state.remoteUrl == "wss://gateway-a.example.test")
            #expect(state.remoteToken.isEmpty)
            #expect(state.remoteTokenUnsupported)
            #expect(state._testDirtyGatewayConfigFields.isEmpty)
            #expect(state.gatewayConfigIsCurrentForRouting)
        }
    }

    @Test(arguments: [false, true])
    func `trusted setup commits its route credentials and pin together`(usesPassword: Bool) async throws {
        let configPath = TestIsolation.tempConfigPath()
        defer { try? FileManager.default.removeItem(atPath: configPath) }
        try await TestIsolation.withIsolatedState(env: ["OPENCLAW_CONFIG_PATH": configPath]) {
            #expect(OpenClawConfigFile.saveDict([
                "gateway": [
                    "mode": "remote",
                    "auth": ["token": "local-token"],
                    "remote": [
                        "transport": "ssh",
                        "url": "ws://127.0.0.1:18789",
                        "sshTarget": "operator@previous.example",
                        "sshIdentity": "/example/previous-key",
                        "token": ["$secretRef": "previous-token"],
                        "password": "previous-password",
                        "tlsFingerprint": String(repeating: "b", count: 64),
                    ],
                ],
            ]))
            var saveAttempts = 0
            let state = AppState(preview: true, gatewayConfigSaver: { root, allowRemoval in
                saveAttempts += 1
                return OpenClawConfigFile.saveDict(root, allowGatewayModeRemoval: allowRemoval)
            })
            state._testEnableGatewayConfigSync()
            let pin = String(repeating: "a", count: 64)
            let payload: [String: Any] = [
                "url": "wss://new.example:8443/proxy/a%2Fb/",
                "tlsFingerprint": "sha256:\(pin)",
                "bootstrapToken": "unused-setup-token",
                usesPassword ? "password" : "token": "new-credential",
            ]
            let input = try String(decoding: JSONSerialization.data(withJSONObject: payload), as: UTF8.self)
            let link = try #require(GatewayConnectDeepLink.fromSetupInput(input))

            try DashboardPrimaryGatewayAdapter(state: state).apply(link: link)

            let persisted = OpenClawConfigFile.loadDict()
            let gateway = try #require(persisted["gateway"] as? [String: Any])
            let remote = try #require(gateway["remote"] as? [String: Any])
            #expect(saveAttempts == 1)
            #expect(remote["url"] as? String == "wss://new.example:8443/proxy/a%2Fb/")
            #expect(remote["token"] as? String == (usesPassword ? nil : "new-credential"))
            #expect(remote["password"] as? String == (usesPassword ? "new-credential" : nil))
            #expect(remote["tlsFingerprint"] as? String == pin)
            #expect(remote["bootstrapToken"] == nil)
            #expect(remote["sshTarget"] == nil)
            #expect(remote["sshIdentity"] == nil)
            #expect((gateway["auth"] as? [String: String])?["token"] == "local-token")
            #expect(state.remoteUrl == link.websocketURL?.absoluteString)
            #expect(state.gatewayConfigIsCurrentForRouting)
        }
    }

    @Test(arguments: [
        "cancel", "selection", "file", "unrelated-file",
        "observed-file", "observed-unrelated-file", "observed-file-round-trip",
    ])
    func `profile promotion follows current primary authority`(interruption: String) async throws {
        let configPath = TestIsolation.tempConfigPath()
        defer { try? FileManager.default.removeItem(atPath: configPath) }
        try await TestIsolation.withIsolatedState(env: ["OPENCLAW_CONFIG_PATH": configPath]) {
            #expect(OpenClawConfigFile.saveDict([
                "gateway": ["mode": "remote", "remote": [
                    "transport": "direct", "url": "wss://previous.example:443", "token": "previous-token",
                ]],
            ]))
            let original = OpenClawConfigFile.loadDict()
            let state = AppState(preview: true)
            state._testEnableGatewayConfigSync()
            let gate = GatewayConfigReadGate()
            let delayedURL = try #require(URL(string: "wss://delayed.example:443"))
            let adapter = DashboardPrimaryGatewayAdapter(state: state, endpoint: { _ in
                await gate.suspendRead()
                return GatewayConnection.EndpointSnapshot(
                    config: (url: delayedURL, token: "delayed-token", password: nil),
                    routeAuthority: nil)
            })
            let promotion = Task { try await adapter.apply(profileID: "delayed") }
            await gate.waitUntilStarted()
            if interruption == "cancel" {
                promotion.cancel()
            } else if interruption == "selection" {
                do {
                    try adapter.apply(link: GatewayConnectDeepLink(
                        host: "newer.example", port: 443, tls: true,
                        bootstrapToken: nil, token: "newer-token", password: nil))
                } catch {
                    await gate.release()
                    _ = await promotion.result
                    throw error
                }
            } else {
                var root = OpenClawConfigFile.loadDict()
                if interruption == "file" || interruption == "observed-file" ||
                    interruption == "observed-file-round-trip"
                {
                    root["gateway"] = ["mode": "remote", "remote": [
                        "transport": "direct", "url": "wss://newer.example:443", "token": "newer-token",
                    ]]
                }
                root["agents"] = ["defaults": ["workspace": "/example/updated-workspace"]]
                #expect(OpenClawConfigFile.saveDict(root))
                if interruption.hasPrefix("observed-") {
                    state.applyConfigOverrides(root)
                }
                if interruption == "observed-file-round-trip" {
                    root["gateway"] = original["gateway"]
                    #expect(OpenClawConfigFile.saveDict(root))
                    state.applyConfigOverrides(root)
                }
            }
            await gate.release()

            let canPromote = interruption == "unrelated-file" || interruption == "observed-unrelated-file"
            if canPromote {
                try await promotion.value
            } else {
                await #expect(throws: Error.self) { try await promotion.value }
            }

            let root = OpenClawConfigFile.loadDict()
            let expectedHost = interruption == "cancel" || interruption == "observed-file-round-trip" ? "previous" :
                canPromote ? "delayed" : "newer"
            let expectedURL = interruption == "selection"
                ? "wss://newer.example"
                : "wss://\(expectedHost).example:443"
            #expect(GatewayRemoteConfig.resolveUrlString(root: root) == expectedURL)
            #expect(GatewayRemoteConfig.resolveTokenString(root: root) == "\(expectedHost)-token")
            if interruption != "cancel", interruption != "selection" {
                #expect((root["agents"] as? [String: [String: String]])?["defaults"]?["workspace"] ==
                    "/example/updated-workspace")
            }
            #expect(state.gatewayConfigIsCurrentForRouting)
        }
    }

    @Test
    func `failed gateway config sync retains dirty fields`() async {
        let configPath = TestIsolation.tempConfigPath()
        await TestIsolation.withIsolatedState(env: ["OPENCLAW_CONFIG_PATH": configPath]) {
            #expect(OpenClawConfigFile.saveDict([
                "gateway": [
                    "mode": "remote",
                    "remote": [
                        "transport": "direct",
                        "url": "wss://gateway.example.test",
                        "token": "disk-token",
                    ],
                ],
            ]))
            let state = AppState(preview: true, gatewayConfigSaver: { _, _ in false })
            state._testEnableGatewayConfigSync()

            state.remoteToken = "app-token"
            await state._testAwaitGatewayConfigSync()

            #expect(state.remoteTokenDirty)
            #expect(state._testDirtyGatewayConfigFields == ["gateway.remote.token"])
            #expect(!state.gatewayConfigIsCurrentForRouting)
            let remote = (OpenClawConfigFile.loadDict()["gateway"] as? [String: Any])?["remote"]
                as? [String: Any]
            #expect(remote?["token"] as? String == "disk-token")
        }
    }

    @Test
    func `config watcher adopts non-dirty remote gateway fields`() async {
        let configPath = TestIsolation.tempConfigPath()
        await TestIsolation.withIsolatedState(env: ["OPENCLAW_CONFIG_PATH": configPath]) {
            #expect(OpenClawConfigFile.saveDict([
                "gateway": [
                    "mode": "remote",
                    "remote": [
                        "transport": "direct",
                        "url": "wss://old-gateway.example.test",
                        "token": "old-token",
                    ],
                ],
            ]))
            let state = AppState(preview: true)

            #expect(OpenClawConfigFile.saveDict([
                "gateway": [
                    "mode": "remote",
                    "remote": [
                        "transport": "ssh",
                        "url": "ws://127.0.0.1:19999",
                        "sshTarget": "alice@new-gateway.example.test",
                        "sshIdentity": "/tmp/new-identity",
                        "token": "new-token",
                    ],
                ],
            ], preserveExistingKeys: true))
            state.applyConfigFromDisk()

            #expect(state.remoteTransport == .ssh)
            #expect(state.remoteUrl == "ws://127.0.0.1:19999")
            #expect(state.remoteTarget == "alice@new-gateway.example.test")
            #expect(state.remoteIdentity == "/tmp/new-identity")
            #expect(state.remoteToken == "new-token")
            #expect(state._testDirtyGatewayConfigFields.isEmpty)
            #expect(state._testConflictedGatewayConfigFields.isEmpty)
        }
    }

    @Test
    func `external token edit after successful sync is not reverted`() async {
        let configPath = TestIsolation.tempConfigPath()
        await TestIsolation.withIsolatedState(env: ["OPENCLAW_CONFIG_PATH": configPath]) {
            #expect(OpenClawConfigFile.saveDict([
                "gateway": [
                    "mode": "remote",
                    "remote": [
                        "transport": "direct",
                        "url": "wss://gateway.example.test",
                        "token": "initial-token",
                    ],
                ],
            ]))
            let state = AppState(preview: true)
            state._testEnableGatewayConfigSync()

            state.remoteToken = "app-token"
            await state._testAwaitGatewayConfigSync()
            #expect(!state.remoteTokenDirty)

            var externalRoot = OpenClawConfigFile.loadDict()
            var gateway = externalRoot["gateway"] as? [String: Any] ?? [:]
            var remote = gateway["remote"] as? [String: Any] ?? [:]
            remote["token"] = "external-token"
            gateway["remote"] = remote
            externalRoot["gateway"] = gateway
            #expect(OpenClawConfigFile.saveDict(externalRoot))

            #expect(state.syncGatewayConfigNow())
            #expect(state.remoteToken == "external-token")
            let persistedRemote = (OpenClawConfigFile.loadDict()["gateway"] as? [String: Any])?["remote"]
                as? [String: Any]
            #expect(persistedRemote?["token"] as? String == "external-token")
        }
    }

    @Test
    func `dirty external token conflict offers both recovery choices`() async {
        let configPath = TestIsolation.tempConfigPath()
        await TestIsolation.withIsolatedState(env: ["OPENCLAW_CONFIG_PATH": configPath]) {
            #expect(OpenClawConfigFile.saveDict([
                "gateway": [
                    "mode": "remote",
                    "remote": [
                        "transport": "ssh",
                        "url": "ws://127.0.0.1:18789",
                        "sshTarget": "alice@gateway.example.test",
                        "sshIdentity": "/tmp/initial-identity",
                        "token": "initial-token",
                    ],
                ],
            ]))
            var rejectSaves = false
            let state = AppState(
                preview: true,
                gatewayConfigSaver: { root, _ in
                    rejectSaves ? false : OpenClawConfigFile.saveDict(root)
                })
            state.remoteIdentity = "/tmp/app-identity"
            state.remoteToken = "app-token"

            var externalRoot = OpenClawConfigFile.loadDict()
            var gateway = externalRoot["gateway"] as? [String: Any] ?? [:]
            var remote = gateway["remote"] as? [String: Any] ?? [:]
            remote.removeValue(forKey: "sshIdentity")
            remote["token"] = "external-token"
            gateway["remote"] = remote
            externalRoot["gateway"] = gateway
            #expect(OpenClawConfigFile.saveDict(externalRoot))
            state.applyConfigFromDisk()

            #expect(state.remoteIdentity == "/tmp/app-identity")
            #expect(state.remoteToken == "app-token")
            #expect(state.remoteTokenDirty)
            #expect(state._testConflictedGatewayConfigFields == [
                "gateway.remote.sshIdentity",
                "gateway.remote.token",
            ])
            #expect(state.gatewayConfigConflict?.fields == [.remoteIdentity, .remoteToken])
            #expect(state.gatewayConfigConflict?.fieldNames == ["Identity file", "Gateway token"])
            #expect(state.gatewayConfigConflict?.message ==
                "These settings changed outside the app while you were editing: " +
                "Identity file and Gateway token. " +
                "Choose which version to keep.")
            #expect(!state.gatewayConfigIsCurrentForRouting)

            state._testEnableGatewayConfigSync()
            #expect(!state.syncGatewayConfigNow())
            var persistedRemote = (OpenClawConfigFile.loadDict()["gateway"] as? [String: Any])?["remote"]
                as? [String: Any]
            #expect(persistedRemote?["token"] as? String == "external-token")
            #expect(state.remoteToken == "app-token")

            #expect(state.useFileGatewayConfigConflict())
            #expect(state.remoteIdentity.isEmpty)
            #expect(state.remoteToken == "external-token")
            #expect(!state.remoteTokenDirty)
            #expect(state.gatewayConfigConflict == nil)
            #expect(state._testConflictedGatewayConfigFields.isEmpty)
            #expect(state.gatewayConfigIsCurrentForRouting)

            state.remoteToken = "kept-token"
            externalRoot = OpenClawConfigFile.loadDict()
            gateway = externalRoot["gateway"] as? [String: Any] ?? [:]
            remote = gateway["remote"] as? [String: Any] ?? [:]
            remote["token"] = "second-external-token"
            gateway["remote"] = remote
            externalRoot["gateway"] = gateway
            #expect(OpenClawConfigFile.saveDict(externalRoot))
            state.applyConfigFromDisk()

            #expect(state.gatewayConfigConflict?.fields == [.remoteToken])
            #expect(state.keepGatewayConfigEdits())
            persistedRemote = (OpenClawConfigFile.loadDict()["gateway"] as? [String: Any])?["remote"]
                as? [String: Any]
            #expect(persistedRemote?["token"] as? String == "kept-token")
            #expect(state.remoteToken == "kept-token")
            #expect(!state.remoteTokenDirty)
            #expect(state.gatewayConfigConflict == nil)
            #expect(state._testConflictedGatewayConfigFields.isEmpty)
            #expect(state.gatewayConfigIsCurrentForRouting)

            state.remoteToken = "unsaved-token"
            externalRoot = OpenClawConfigFile.loadDict()
            gateway = externalRoot["gateway"] as? [String: Any] ?? [:]
            remote = gateway["remote"] as? [String: Any] ?? [:]
            remote["token"] = "third-external-token"
            gateway["remote"] = remote
            externalRoot["gateway"] = gateway
            #expect(OpenClawConfigFile.saveDict(externalRoot))
            state.applyConfigFromDisk()

            rejectSaves = true
            #expect(!state.keepGatewayConfigEdits())
            persistedRemote = (OpenClawConfigFile.loadDict()["gateway"] as? [String: Any])?["remote"]
                as? [String: Any]
            #expect(persistedRemote?["token"] as? String == "third-external-token")
            #expect(state.remoteToken == "unsaved-token")
            #expect(state.gatewayConfigConflict?.fields == [.remoteToken])
            #expect(state._testConflictedGatewayConfigFields == ["gateway.remote.token"])
            #expect(!state.gatewayConfigIsCurrentForRouting)
        }
    }

    @Test
    func `dirty token does not claim an externally changed remote URL`() async {
        let configPath = TestIsolation.tempConfigPath()
        await TestIsolation.withIsolatedState(env: ["OPENCLAW_CONFIG_PATH": configPath]) {
            #expect(OpenClawConfigFile.saveDict([
                "gateway": [
                    "mode": "remote",
                    "remote": [
                        "transport": "direct",
                        "url": "wss://old-gateway.example.test",
                        "token": "initial-token",
                    ],
                ],
            ]))
            let state = AppState(preview: true)
            state.remoteToken = "app-token"

            var externalRoot = OpenClawConfigFile.loadDict()
            var gateway = externalRoot["gateway"] as? [String: Any] ?? [:]
            var remote = gateway["remote"] as? [String: Any] ?? [:]
            remote["url"] = "wss://new-gateway.example.test"
            gateway["remote"] = remote
            externalRoot["gateway"] = gateway
            #expect(OpenClawConfigFile.saveDict(externalRoot))
            state.applyConfigFromDisk()

            #expect(state.remoteToken == "app-token")
            #expect(state.remoteUrl == "wss://new-gateway.example.test")
            #expect(state._testConflictedGatewayConfigFields.isEmpty)

            state._testEnableGatewayConfigSync()
            #expect(state.syncGatewayConfigNow())
            let persistedRemote = (OpenClawConfigFile.loadDict()["gateway"] as? [String: Any])?["remote"]
                as? [String: Any]
            #expect(persistedRemote?["token"] as? String == "app-token")
            #expect(persistedRemote?["url"] as? String == "wss://new-gateway.example.test")
        }
    }

    @Test
    func `config watcher endpoint replacement clears and ignores stale discovery identity`() {
        let previousGatewayPreference = captureGatewayPreference()
        let previousPending = UserDefaults.standard.object(forKey: onboardingSystemAgentPendingKey)
        defer {
            restoreGatewayPreference(previousGatewayPreference)
            if let previousPending {
                UserDefaults.standard.set(previousPending, forKey: onboardingSystemAgentPendingKey)
            } else {
                OnboardingSystemAgentResumeStore.clear()
            }
        }
        let state = AppState(preview: true)
        state.applyConfigOverrides([
            "gateway": [
                "mode": "remote",
                "remote": [
                    "transport": "direct",
                    "url": "wss://gateway-a.example.test",
                ],
            ],
        ])
        GatewayDiscoveryPreferences.setPreferredStableID("gateway-a")
        OnboardingSystemAgentResumeStore.markPending(routeIdentity: "remote:id:gateway-a")

        state.applyConfigOverrides([
            "gateway": [
                "mode": "remote",
                "remote": [
                    "transport": "direct",
                    "url": "wss://gateway-b.example.test",
                ],
            ],
        ])

        #expect(state.remoteUrl == "wss://gateway-b.example.test")
        #expect(GatewayDiscoveryPreferences.preferredStableID() == nil)
        let routeIdentity = OnboardingSystemAgentResumeStore.selectedRouteIdentity(
            state: state)
        #expect(routeIdentity?.hasPrefix("remote:direct:") == true)
        #expect(routeIdentity != "remote:id:gateway-a")
        #expect(!OnboardingSystemAgentResumeStore.isPending(for: routeIdentity))
        #expect(OnboardingSystemAgentResumeStore.isPending(for: "remote:id:gateway-a"))
    }

    @Test
    func `config watcher explicit ssh target replacement clears stale discovery identity`() {
        let previousGatewayPreference = captureGatewayPreference()
        defer { restoreGatewayPreference(previousGatewayPreference) }
        let state = AppState(preview: true)
        state.applyConfigOverrides([
            "gateway": [
                "mode": "remote",
                "remote": [
                    "transport": "ssh",
                    "url": "ws://127.0.0.1:18789",
                    "sshTarget": "alice@gateway-a.example.test",
                ],
            ],
        ])
        GatewayDiscoveryPreferences.setPreferredStableID("gateway-a")

        state.applyConfigOverrides([
            "gateway": [
                "mode": "remote",
                "remote": [
                    "transport": "ssh",
                    "url": "ws://127.0.0.1:18789",
                    "sshTarget": "bob@gateway-b.example.test",
                ],
            ],
        ])

        #expect(state.remoteTarget == "bob@gateway-b.example.test")
        #expect(GatewayDiscoveryPreferences.preferredStableID() == nil)
    }

    @Test
    func `config watcher explicit blank SSH fields clear stale defaults`() {
        let previousGatewayPreference = captureGatewayPreference()
        defer { restoreGatewayPreference(previousGatewayPreference) }
        let state = AppState(preview: true)
        state.applyConfigOverrides([
            "gateway": [
                "mode": "remote",
                "remote": [
                    "transport": "ssh",
                    "url": "ws://127.0.0.1:18789",
                    "sshTarget": "alice@gateway-a.example.test",
                    "sshIdentity": "/tmp/gateway-a-id",
                ],
            ],
        ])
        GatewayDiscoveryPreferences.setPreferredStableID("gateway-a")

        state.applyConfigOverrides([
            "gateway": [
                "mode": "remote",
                "remote": [
                    "transport": "ssh",
                    "url": "ws://127.0.0.1:18789",
                    "sshTarget": "   ",
                    "sshIdentity": "   ",
                ],
            ],
        ])

        #expect(state.remoteTarget.isEmpty)
        #expect(state.remoteIdentity.isEmpty)
        #expect(GatewayDiscoveryPreferences.preferredStableID() == nil)
    }

    @Test
    func `cold direct config replacement clears the prior discovery owner`() async {
        let configPath = TestIsolation.tempConfigPath()
        let previousGatewayPreference = captureGatewayPreference()
        defer { restoreGatewayPreference(previousGatewayPreference) }

        await TestIsolation.withIsolatedState(
            env: ["OPENCLAW_CONFIG_PATH": configPath],
            defaults: [connectionModeKey: AppState.ConnectionMode.remote.rawValue])
        {
            #expect(OpenClawConfigFile.saveDict([
                "gateway": [
                    "mode": "remote",
                    "remote": [
                        "transport": "direct",
                        "url": "wss://gateway-b.example.test",
                    ],
                ],
            ]))
            let oldBinding = GatewayDiscoveryPreferences.routeBinding(
                connectionMode: .remote,
                remoteTransport: .direct,
                remoteURL: "wss://gateway-a.example.test",
                remoteTarget: "")
            GatewayDiscoveryPreferences.setPreferredStableID(
                "gateway-a",
                routeBinding: oldBinding)

            let state = AppState(preview: true)

            #expect(state.remoteUrl == "wss://gateway-b.example.test")
            #expect(state.reconcilePreferredGatewayRouteBinding())
            #expect(GatewayDiscoveryPreferences.preferredStableID() == nil)
            #expect(GatewayDiscoveryPreferences.preferredRouteBinding() == nil)
        }
    }
}

@MainActor
extension AppStateRemoteConfigTests {
    @Test
    func `cold SSH config replacement overrides stale defaults and clears their owner`() async {
        let configPath = TestIsolation.tempConfigPath()
        let previousGatewayPreference = captureGatewayPreference()
        defer { restoreGatewayPreference(previousGatewayPreference) }

        await TestIsolation.withIsolatedState(
            env: ["OPENCLAW_CONFIG_PATH": configPath],
            defaults: [
                connectionModeKey: AppState.ConnectionMode.remote.rawValue,
                remoteTargetKey: "alice@gateway-a.example.test",
                remoteIdentityKey: "/tmp/gateway-a-id",
            ]) {
                #expect(OpenClawConfigFile.saveDict([
                    "gateway": [
                        "mode": "remote",
                        "remote": [
                            "transport": "ssh",
                            "url": "ws://127.0.0.1:18789",
                            "sshTarget": "bob@gateway-b.example.test",
                            "sshIdentity": "/tmp/gateway-b-id",
                        ],
                    ],
                ]))
                let oldBinding = GatewayDiscoveryPreferences.routeBinding(
                    connectionMode: .remote,
                    remoteTransport: .ssh,
                    remoteURL: "ws://127.0.0.1:18789",
                    remoteTarget: "alice@gateway-a.example.test")
                GatewayDiscoveryPreferences.setPreferredStableID(
                    "gateway-a",
                    routeBinding: oldBinding)

                let state = AppState(preview: true)
                let settings = CommandResolver.connectionSettings()

                #expect(state.remoteTarget == "bob@gateway-b.example.test")
                #expect(state.remoteIdentity == "/tmp/gateway-b-id")
                #expect(settings.target == "bob@gateway-b.example.test")
                #expect(settings.identity == "/tmp/gateway-b-id")
                #expect(state.reconcilePreferredGatewayRouteBinding())
                #expect(GatewayDiscoveryPreferences.preferredStableID() == nil)
                #expect(GatewayDiscoveryPreferences.preferredRouteBinding() == nil)
            }
    }

    @Test
    func `cold explicit blank SSH fields clear stale defaults`() async {
        let configPath = TestIsolation.tempConfigPath()
        let previousGatewayPreference = captureGatewayPreference()
        defer { restoreGatewayPreference(previousGatewayPreference) }

        await TestIsolation.withIsolatedState(
            env: ["OPENCLAW_CONFIG_PATH": configPath],
            defaults: [
                connectionModeKey: AppState.ConnectionMode.remote.rawValue,
                remoteTargetKey: "alice@gateway-a.example.test",
                remoteIdentityKey: "/tmp/gateway-a-id",
            ]) {
                #expect(OpenClawConfigFile.saveDict([
                    "gateway": [
                        "mode": "remote",
                        "remote": [
                            "transport": "ssh",
                            "url": "ws://127.0.0.1:18789",
                            "sshTarget": "   ",
                            "sshIdentity": "   ",
                        ],
                    ],
                ]))

                let state = AppState(preview: true)
                let settings = CommandResolver.connectionSettings()

                #expect(state.remoteTarget.isEmpty)
                #expect(state.remoteIdentity.isEmpty)
                #expect(settings.target.isEmpty)
                #expect(settings.identity.isEmpty)
            }
    }
}

extension AppStateRemoteConfigTests {
    @Test
    func `updated remote gateway config sets trimmed token`() {
        let remote = AppState.updatedRemoteGatewayConfig(
            current: [:],
            draft: .init(
                transport: .ssh,
                remoteUrl: "",
                remoteHost: "gateway.example",
                remoteTarget: "alice@gateway.example",
                remoteIdentity: "/tmp/id_ed25519",
                remoteToken: "  secret-token  ",
                dirtyFields: [.remoteToken])).remote

        #expect(remote["token"] as? String == "secret-token")
    }

    @Test
    func `updated remote gateway config clears token when blank`() {
        let remote = AppState.updatedRemoteGatewayConfig(
            current: ["token": "old-token"],
            draft: .init(
                transport: .direct,
                remoteUrl: "wss://gateway.example",
                remoteHost: nil,
                remoteTarget: "",
                remoteIdentity: "",
                remoteToken: "   ",
                dirtyFields: [.remoteToken])).remote

        #expect((remote["token"] as? String) == nil)
    }

    @Test
    func `updated remote gateway config pins loopback url for ssh transport`() {
        let remote = AppState.updatedRemoteGatewayConfig(
            current: ["url": "ws://gateway.example:18789"],
            draft: .init(
                transport: .ssh,
                remoteUrl: "",
                remoteHost: "gateway.example",
                remoteTarget: "alice@gateway.example",
                remoteIdentity: "",
                remoteToken: "",
                dirtyFields: [.remoteTransport, .remoteUrl, .remoteTarget, .remoteHostKeyPolicy])).remote

        #expect(remote["url"] as? String == "ws://127.0.0.1:18789")
        #expect(remote["transport"] as? String == "ssh")
        #expect(remote["sshTarget"] as? String == "alice@gateway.example")
    }

    @Test
    func `updated remote gateway config keeps OpenSSH opt in only for the same target`() {
        let sameTarget = AppState.updatedRemoteGatewayConfig(
            current: [
                "sshHostKeyPolicy": "openssh",
                "sshTarget": "alice@gateway.example",
            ],
            draft: .init(
                transport: .ssh,
                remoteUrl: "",
                remoteHost: nil,
                remoteTarget: "alice@gateway.example",
                remoteIdentity: "",
                remoteToken: "",
                dirtyFields: [.remoteTarget, .remoteHostKeyPolicy])).remote
        let changedTarget = AppState.updatedRemoteGatewayConfig(
            current: [
                "sshHostKeyPolicy": "openssh",
                "sshTarget": "old-gateway-alias",
            ],
            draft: .init(
                transport: .ssh,
                remoteUrl: "",
                remoteHost: nil,
                remoteTarget: "new-gateway-alias",
                remoteIdentity: "",
                remoteToken: "",
                dirtyFields: [.remoteTarget, .remoteHostKeyPolicy])).remote

        #expect(sameTarget["sshHostKeyPolicy"] as? String == "openssh")
        #expect(changedTarget["sshHostKeyPolicy"] as? String == "strict")
    }

    @Test
    func `updated remote gateway config preserves custom loopback tunnel port`() {
        let remote = AppState.updatedRemoteGatewayConfig(
            current: ["url": "ws://localhost.:29876"],
            draft: .init(
                transport: .ssh,
                remoteUrl: "",
                remoteHost: "gateway.example",
                remoteTarget: "alice@gateway.example",
                remoteIdentity: "",
                remoteToken: "",
                dirtyFields: [.remoteUrl])).remote

        #expect(remote["url"] as? String == "ws://127.0.0.1:29876")
    }

    @Test
    func `updated remote gateway config preserves custom port when existing host matches ssh target`() {
        let remote = AppState.updatedRemoteGatewayConfig(
            current: ["url": "ws://gateway.example:19999"],
            draft: .init(
                transport: .ssh,
                remoteUrl: "",
                remoteHost: nil,
                remoteTarget: "alice@gateway.example",
                remoteIdentity: "",
                remoteToken: "",
                dirtyFields: [.remoteUrl])).remote

        #expect(remote["url"] as? String == "ws://127.0.0.1:19999")
    }

    @Test
    func `updated remote gateway config drops custom port when existing host does not match ssh target`() {
        let remote = AppState.updatedRemoteGatewayConfig(
            current: ["url": "ws://other-host.example:19999"],
            draft: .init(
                transport: .ssh,
                remoteUrl: "",
                remoteHost: "gateway.example",
                remoteTarget: "alice@gateway.example",
                remoteIdentity: "",
                remoteToken: "",
                dirtyFields: [.remoteUrl])).remote

        #expect(remote["url"] as? String == "ws://127.0.0.1:18789")
    }

    @Test
    func `updated remote gateway config does not preserve port for hostname prefix collision`() {
        let remote = AppState.updatedRemoteGatewayConfig(
            current: ["url": "ws://example.attacker.tld:19999"],
            draft: .init(
                transport: .ssh,
                remoteUrl: "",
                remoteHost: nil,
                remoteTarget: "alice@example.com",
                remoteIdentity: "",
                remoteToken: "",
                dirtyFields: [.remoteUrl])).remote

        #expect(remote["url"] as? String == "ws://127.0.0.1:18789")
    }

    @Test
    func `app state init does not infer loopback host into remote target`() async {
        let configPath = TestIsolation.tempConfigPath()
        await TestIsolation.withIsolatedState(
            env: ["OPENCLAW_CONFIG_PATH": configPath],
            defaults: [remoteTargetKey: nil])
        {
            OpenClawConfigFile.saveDict([
                "gateway": [
                    "mode": "remote",
                    "remote": [
                        "url": "ws://127.0.0.1:19999",
                    ],
                ],
            ])

            let state = AppState(preview: true)
            #expect(state.remoteTarget.isEmpty)
        }
    }

    @Test
    func `app state init preserves existing remote target when remote url is loopback`() async {
        let configPath = TestIsolation.tempConfigPath()
        await TestIsolation.withIsolatedState(
            env: ["OPENCLAW_CONFIG_PATH": configPath],
            defaults: [remoteTargetKey: "alice@gateway.example"])
        {
            OpenClawConfigFile.saveDict([
                "gateway": [
                    "mode": "remote",
                    "remote": [
                        "url": "ws://127.0.0.1:19999",
                    ],
                ],
            ])

            let state = AppState(preview: true)
            #expect(state.remoteTarget == "alice@gateway.example")
        }
    }

    @Test
    func `app state init preserves legacy SSH tunnel config until transport is explicit`() async {
        let configPath = TestIsolation.tempConfigPath()
        await TestIsolation.withIsolatedState(
            env: ["OPENCLAW_CONFIG_PATH": configPath],
            defaults: [remoteTargetKey: nil])
        {
            OpenClawConfigFile.saveDict([
                "gateway": [
                    "mode": "remote",
                    "remote": [
                        "url": "ws://127.0.0.1:18789",
                        "sshTarget": "steipete@192.168.0.202",
                    ],
                ],
            ])

            let state = AppState(preview: true)
            #expect(state.remoteTransport == .ssh)
            #expect(state.remoteUrl == "ws://127.0.0.1:18789")
        }
    }

    @Test
    func `synced gateway root preserves object token across mode and transport changes when untouched`() {
        let initialRoot: [String: Any] = [
            "gateway": [
                "mode": "remote",
                "remote": [
                    "transport": "direct",
                    "url": "wss://old-gateway.example",
                    "token": [
                        "$secretRef": "gateway-token", // pragma: allowlist secret
                    ],
                ],
            ],
        ]

        let sshRoot = AppState.syncedGatewayRoot(
            currentRoot: initialRoot,
            draft: .init(
                connectionMode: .remote,
                remoteTransport: .ssh,
                remoteTarget: "alice@gateway.example",
                remoteIdentity: "",
                remoteUrl: "",
                remoteToken: "",
                dirtyFields: [
                    .remoteTransport,
                    .remoteUrl,
                    .remoteTarget,
                    .remoteIdentity,
                    .remoteHostKeyPolicy,
                ]))
        let sshRemote = (sshRoot.root["gateway"] as? [String: Any])?["remote"] as? [String: Any]
        #expect((sshRemote?["token"] as? [String: String])?["$secretRef"] ==
            "gateway-token") // pragma: allowlist secret

        let localRoot = AppState.syncedGatewayRoot(
            currentRoot: sshRoot.root,
            draft: .init(
                connectionMode: .local,
                remoteTransport: .ssh,
                remoteTarget: "",
                remoteIdentity: "",
                remoteUrl: "",
                remoteToken: "",
                dirtyFields: [.mode]))
        let localGateway = localRoot.root["gateway"] as? [String: Any]
        let localRemote = localGateway?["remote"] as? [String: Any]
        #expect(localGateway?["mode"] as? String == "local")
        #expect((localRemote?["token"] as? [String: String])?["$secretRef"] ==
            "gateway-token") // pragma: allowlist secret
    }

    @Test
    func `updated remote gateway config replaces object token when user enters plaintext`() {
        let remote = AppState.updatedRemoteGatewayConfig(
            current: [
                "token": [
                    "$secretRef": "gateway-token", // pragma: allowlist secret
                ],
            ],
            draft: .init(
                transport: .direct,
                remoteUrl: "wss://gateway.example",
                remoteHost: nil,
                remoteTarget: "",
                remoteIdentity: "",
                remoteToken: "  fresh-token  ",
                dirtyFields: [.remoteToken])).remote

        #expect(remote["token"] as? String == "fresh-token")
    }

    @Test
    func `updated remote gateway config clears object token only after explicit edit`() {
        let current: [String: Any] = [
            "token": [
                "$secretRef": "gateway-token", // pragma: allowlist secret
            ],
        ]

        let preserved = AppState.updatedRemoteGatewayConfig(
            current: current,
            draft: .init(
                transport: .direct,
                remoteUrl: "wss://gateway.example",
                remoteHost: nil,
                remoteTarget: "",
                remoteIdentity: "",
                remoteToken: "",
                dirtyFields: [])).remote
        #expect((preserved["token"] as? [String: String])?["$secretRef"] == "gateway-token") // pragma: allowlist secret

        let cleared = AppState.updatedRemoteGatewayConfig(
            current: current,
            draft: .init(
                transport: .direct,
                remoteUrl: "wss://gateway.example",
                remoteHost: nil,
                remoteTarget: "",
                remoteIdentity: "",
                remoteToken: "   ",
                dirtyFields: [.remoteToken])).remote
        #expect((cleared["token"] as? String) == nil)
    }

    @Test
    func `synced gateway root preserves gateway auth across mode changes`() {
        let initialRoot: [String: Any] = [
            "gateway": [
                "mode": "remote",
                "auth": [
                    "mode": "token",
                    "token": "test-token", // pragma: allowlist secret
                ],
                "remote": [
                    "transport": "direct",
                    "url": "wss://old-gateway.example",
                ],
            ],
        ]

        let localRoot = AppState.syncedGatewayRoot(
            currentRoot: initialRoot,
            draft: .init(
                connectionMode: .local,
                remoteTransport: .ssh,
                remoteTarget: "",
                remoteIdentity: "",
                remoteUrl: "",
                remoteToken: "",
                dirtyFields: [.mode]))
        let localGateway = localRoot.root["gateway"] as? [String: Any]
        let auth = localGateway?["auth"] as? [String: Any]
        #expect(localGateway?["mode"] as? String == "local")
        #expect(auth?["mode"] as? String == "token")
        #expect(auth?["token"] as? String == "test-token") // pragma: allowlist secret
    }
}

extension AppStateRemoteConfigTests {
    @Test(arguments: ["local", "clear-mode", "clear-url"])
    func `CLI primary saves authorize removal only for an explicit clear`(selection: String) async throws {
        let configPath = TestIsolation.tempConfigPath()
        defer { try? FileManager.default.removeItem(atPath: configPath) }
        try await TestIsolation.withIsolatedState(env: ["OPENCLAW_CONFIG_PATH": configPath]) {
            let unconfigured = selection != "local"
            let hadMode = selection != "clear-url"
            var gateway: [String: Any] = [
                "remote": ["transport": "direct", "url": "wss://gateway.example"],
            ]
            if hadMode { gateway["mode"] = "remote" }
            let original: [String: Any] = ["gateway": gateway]
            try JSONSerialization.data(withJSONObject: original).write(to: URL(fileURLWithPath: configPath))
            var removalPermissions: [Bool] = []
            let state = AppState(preview: true, gatewayConfigSaver: { _, allowGatewayModeRemoval in
                removalPermissions.append(allowGatewayModeRemoval)
                return false
            })
            state._testEnableGatewayConfigSync()
            let configuration: PrimaryGatewayControlConfiguration = unconfigured ? .clear : .local
            #expect(throws: PrimaryGatewayControlError.self) {
                try state.setPrimaryGateway(configuration)
            }
            #expect(removalPermissions == [unconfigured && hadMode])
            #expect(NSDictionary(dictionary: OpenClawConfigFile.loadDict()).isEqual(to: original))
        }
    }

    /// "Set up later" is kept in the app's defaults: the file's `gateway.mode` belongs to
    /// whichever Gateway runs from it, so the selection must not write, and the re-read after the
    /// sync must not snap the app back to the file's mode.
    @Test(arguments: ["local", "remote"])
    func `set up later leaves the config file untouched and holds across re-reads`(fileMode: String) async throws {
        let configPath = TestIsolation.tempConfigPath()
        defer { try? FileManager.default.removeItem(atPath: configPath) }
        try await TestIsolation.withIsolatedState(env: ["OPENCLAW_CONFIG_PATH": configPath]) {
            var gateway: [String: Any] = ["mode": fileMode, "auth": ["token": "local-token"]]
            if fileMode == "remote" {
                gateway["remote"] = ["transport": "direct", "url": "wss://gateway.example"]
            }
            let original: [String: Any] = ["gateway": gateway]
            try JSONSerialization.data(withJSONObject: original).write(to: URL(fileURLWithPath: configPath))
            var saves = 0
            let state = AppState(preview: true, gatewayConfigSaver: { _, _ in
                saves += 1
                return false
            })
            state._testEnableGatewayConfigSync()
            state.connectionMode = fileMode == "remote" ? .remote : .local
            await state._testAwaitGatewayConfigSync()

            state.connectionMode = .unconfigured
            state.applyConfigOverrides(original)
            #expect(state._testDirtyGatewayConfigFields.contains("gateway.mode"))
            await state._testAwaitGatewayConfigSync()

            #expect(saves == 0)
            #expect(state.gatewayConfigSyncFailure == nil)
            #expect(state.gatewayConfigIsCurrentForRouting)
            #expect(state.connectionMode == .unconfigured)
            #expect(state._testDirtyGatewayConfigFields.isEmpty)
            #expect(NSDictionary(dictionary: OpenClawConfigFile.loadDict()).isEqual(to: original))

            // The file watcher re-reads the unchanged file: the deferral holds.
            state.applyConfigOverrides(original)
            #expect(state.connectionMode == .unconfigured)

            // Another writer edits the gateway section: the deferral lapses and the file wins.
            var edited = gateway
            edited["mode"] = "local"
            edited["port"] = 19001
            state.applyConfigOverrides(["gateway": edited])
            #expect(state.connectionMode == .local)
        }
    }

    /// An explicit selection through the control CLI wins over a deferred choice even when it
    /// leaves the file as it is (the file already says local).
    @Test
    func `explicit primary selection retires a deferral without a file change`() async throws {
        let configPath = TestIsolation.tempConfigPath()
        defer { try? FileManager.default.removeItem(atPath: configPath) }
        try await TestIsolation.withIsolatedState(env: ["OPENCLAW_CONFIG_PATH": configPath]) {
            let original: [String: Any] = ["gateway": ["mode": "local", "auth": ["token": "local-token"]]]
            try JSONSerialization.data(withJSONObject: original).write(to: URL(fileURLWithPath: configPath))
            var saves = 0
            let state = AppState(preview: true, gatewayConfigSaver: { _, _ in
                saves += 1
                return false
            })
            state._testEnableGatewayConfigSync()
            state.connectionMode = .unconfigured
            await state._testAwaitGatewayConfigSync()
            #expect(state.connectionMode == .unconfigured)

            try state.setPrimaryGateway(.local)

            #expect(saves == 0)
            #expect(state.connectionMode == .local)
            // A later re-read of the unchanged file keeps the explicit choice.
            state.applyConfigOverrides(original)
            #expect(state.connectionMode == .local)
            #expect(NSDictionary(dictionary: OpenClawConfigFile.loadDict()).isEqual(to: original))
        }
    }
}

@MainActor
struct ConnectionModeResolverDeferralTests {
    private func isolatedDefaults() throws -> (UserDefaults, String) {
        let suiteName = "ai.openclaw.tests.resolver-deferral.\(UUID().uuidString)"
        return try (#require(UserDefaults(suiteName: suiteName)), suiteName)
    }

    @Test
    func `deferred primary outranks the file while its gateway section is unchanged`() throws {
        let (defaults, suiteName) = try isolatedDefaults()
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let root: [String: Any] = ["gateway": ["mode": "local", "port": 18789]]
        defaults.set(ConnectionModeResolver.gatewayRoutingFingerprint(root), forKey: primaryGatewayDeferredFingerprintKey)

        let resolved = ConnectionModeResolver.resolve(root: root, defaults: defaults)
        #expect(resolved == EffectiveConnectionMode(mode: .unconfigured, source: .deferredPrimary))
        // Bookkeeping outside the gateway section does not retire the deferral.
        let touched: [String: Any] = ["gateway": ["mode": "local", "port": 18789], "meta": ["lastTouchedAt": "now"]]
        #expect(ConnectionModeResolver.resolve(root: touched, defaults: defaults).source == .deferredPrimary)
    }

    @Test(arguments: ["mode", "port"])
    func `an edited gateway section retires the deferral`(edit: String) throws {
        let (defaults, suiteName) = try isolatedDefaults()
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let root: [String: Any] = ["gateway": ["mode": "local", "port": 18789]]
        defaults.set(ConnectionModeResolver.gatewayRoutingFingerprint(root), forKey: primaryGatewayDeferredFingerprintKey)

        let editedGateway: [String: Any] = edit == "mode"
            ? ["mode": "remote", "remote": ["url": "wss://gateway.example"]]
            : ["mode": "local", "port": 19001]
        let resolved = ConnectionModeResolver.resolve(root: ["gateway": editedGateway], defaults: defaults)
        #expect(resolved.source == .configMode)
        #expect(resolved.mode == (edit == "mode" ? .remote : .local))
    }

    @Test
    func `the deferral record is a digest and carries no credential bytes`() throws {
        let root: [String: Any] = [
            "gateway": ["mode": "local", "auth": ["token": "super-secret-token"], "remote": ["token": "remote-secret"]],
        ]
        let fingerprint = try #require(ConnectionModeResolver.gatewayRoutingFingerprint(root))
        #expect(fingerprint.count == 32)
        let text = String(decoding: fingerprint, as: UTF8.self)
        #expect(!text.contains("super-secret-token"))
        #expect(!text.contains("remote-secret"))
        #expect(!text.contains("gateway"))
        // Same section, same digest; a token change changes it.
        #expect(ConnectionModeResolver.gatewayRoutingFingerprint(root) == fingerprint)
        let rotated: [String: Any] = ["gateway": ["mode": "local", "auth": ["token": "other"], "remote": ["token": "remote-secret"]]]
        #expect(ConnectionModeResolver.gatewayRoutingFingerprint(rotated) != fingerprint)
    }

    @Test
    func `without a deferral the file mode wins over a stored unconfigured mode`() throws {
        let (defaults, suiteName) = try isolatedDefaults()
        defer { defaults.removePersistentDomain(forName: suiteName) }
        defaults.set(AppState.ConnectionMode.unconfigured.rawValue, forKey: connectionModeKey)
        let resolved = ConnectionModeResolver.resolve(root: ["gateway": ["mode": "local"]], defaults: defaults)
        #expect(resolved == EffectiveConnectionMode(mode: .local, source: .configMode))
    }
}

@MainActor
struct AppStateGatewaySyncDraftTests {
    @Test(arguments: [false, true], [false, true])
    func `unconfigured draft keeps gateway.mode and gateway.remote`(hadMode: Bool, ownsMode: Bool) {
        var gateway: [String: Any] = [
            "remote": ["url": "wss://previous.example", "token": "previous-remote-token"],
            "auth": ["token": "local-token"],
        ]
        if hadMode { gateway["mode"] = "local" }
        let root: [String: Any] = ["gateway": gateway]
        let replacement = AppState.syncedGatewayRoot(
            currentRoot: root,
            draft: .init(
                connectionMode: .unconfigured,
                remoteTransport: .direct,
                remoteTarget: "",
                remoteIdentity: "",
                remoteUrl: "wss://gateway.example",
                remoteToken: "",
                dirtyFields: ownsMode ? [.mode, .remoteUrl] : [.remoteUrl]))
        let nextGateway = replacement.root["gateway"] as? [String: Any]
        #expect((nextGateway?["auth"] as? [String: String])?["token"] == "local-token")
        #expect(nextGateway?["mode"] as? String == (hadMode ? "local" : nil))
        if ownsMode {
            // "Set up later": the file is left exactly as it was.
            #expect(!replacement.changed)
            #expect(NSDictionary(dictionary: replacement.root).isEqual(to: root))
        } else {
            // A remote edit while unconfigured still persists its own fields.
            #expect(replacement.changed)
            #expect((nextGateway?["remote"] as? [String: String])?["url"] == "wss://gateway.example")
        }
    }

    @Test
    func `clearing the primary ignores incomplete remote edits only when the mode is owned`() {
        var draft = AppState.GatewayConfigSyncDraft(
            connectionMode: .unconfigured,
            remoteTransport: .direct,
            remoteTarget: "",
            remoteIdentity: "",
            remoteUrl: "",
            remoteToken: "",
            dirtyFields: [.mode, .remoteUrl])
        #expect(AppState.gatewayDraftCanPersist(draft))
        draft.dirtyFields = [.remoteUrl]
        #expect(!AppState.gatewayDraftCanPersist(draft))
    }

    @Test(arguments: [AppState.ConnectionMode.local, .remote])
    func `configured drafts write their mode`(mode: AppState.ConnectionMode) {
        let replacement = AppState.syncedGatewayRoot(
            currentRoot: ["gateway": ["mode": "remote"]],
            draft: .init(
                connectionMode: mode,
                remoteTransport: .direct,
                remoteTarget: "",
                remoteIdentity: "",
                remoteUrl: "wss://gateway.example",
                remoteToken: "",
                dirtyFields: [.mode]))
        // The file already says remote: a remote draft is a no-op, a local draft rewrites the mode.
        #expect(replacement.changed == (mode == .local))
        #expect((replacement.root["gateway"] as? [String: Any])?["mode"] as? String == mode.rawValue)
    }
}
