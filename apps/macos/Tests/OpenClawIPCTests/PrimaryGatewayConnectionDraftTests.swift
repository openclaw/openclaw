import Foundation
import OpenClawKit
import Testing
@testable import OpenClaw

@Suite(.serialized)
@MainActor
struct PrimaryGatewayConnectionDraftTests {
    private let savedURL = "wss://saved.example.test/"
    private let pin = String(repeating: "a", count: 64)

    private func withSavedConnection(
        remote: [String: Any]? = nil,
        localPort: Int? = nil,
        appPort: String? = nil,
        mode: String = "remote",
        hostsLocalGateway: Bool = false,
        _ body: @MainActor (AppState, [String: Any]) async throws -> Void) async throws
    {
        let directory = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: directory) }
        try await TestIsolation.withIsolatedState(
            launchAgentHomeDirectory: directory,
            env: [
                "OPENCLAW_CONFIG_PATH": directory.appendingPathComponent("openclaw.json").path,
                "OPENCLAW_GATEWAY_PORT": appPort,
            ],
            defaults: [
                "gatewayPort": nil,
                pauseDefaultsKey: nil,
                GatewayLaunchAgentManager.resumeCommandKey: nil,
                hostsLocalGatewayWithRemotePrimaryKey: hostsLocalGateway,
                "openclaw.remotePrimaryFingerprint": nil,
                primaryGatewayDeferredFingerprintKey: nil,
            ])
        {
            var gateway: [String: Any] = [
                "mode": mode,
                "remote": remote ?? [
                    "transport": "direct", "url": self.savedURL,
                    "token": "saved-test-token", "password": "saved-test-password",
                    "tlsFingerprint": self.pin,
                ],
            ]
            if let localPort { gateway["port"] = localPort }
            let root: [String: Any] = ["gateway": gateway]
            #expect(OpenClawConfigFile.saveDict(root))
            let state = AppState(preview: true)
            state._testEnableGatewayConfigSync()
            try await body(state, root)
            await state._testAwaitGatewayConfigSync()
        }
    }

    private func installService(executable: String, port: Int) throws {
        let plist = GatewayLaunchAgentManager.plistURL(
            homeDirectory: LaunchAgentPlist.homeDirectoryURL, profile: .current)
        try FileManager.default.createDirectory(
            at: plist.deletingLastPathComponent(), withIntermediateDirectories: true)
        try PropertyListSerialization.data(
            fromPropertyList: ["ProgramArguments": [executable, "gateway", "--port", String(port)]],
            format: .xml, options: 0).write(to: plist)
    }

    @Test(arguments: [false, true])
    func managedGatewaySwitchesCLIToRemote(paused: Bool) async throws {
        try await self.withSavedConnection(remote: [:], localPort: 18789, mode: "local") { state, _ in
            if paused {
                let root = CLIInstaller.installPrefix()
                let prefix = ["\(root)/tools/node/bin/node", "\(root)/lib/node_modules/openclaw/openclaw.mjs"]
                let command = try GatewayLaunchAgentManager.resumeData(for: .init(prefix: prefix, sqliteLibrary: nil))
                AppDefaults.standard.set(command, forKey: GatewayLaunchAgentManager.resumeCommandKey)
                AppDefaults.standard.set(true, forKey: pauseDefaultsKey)
            } else {
                try self.installService(executable: CLIInstaller.managedExecutableLocation(), port: 18789)
            }
            let draft = PrimaryGatewayConnectionDraft(state: state)
            draft.transport = .direct
            draft.input = self.savedURL
            try draft.save()

            let gateway = OpenClawConfigFile.loadDict()["gateway"] as? [String: Any]
            #expect(gateway?["mode"] as? String == "remote")
        }
    }

    @Test(arguments: [AppState.RemoteTransport.direct, .ssh])
    func remotePrimaryPreservesLocalGateway(transport: AppState.RemoteTransport) async throws {
        try await self.withSavedConnection(remote: [:], localPort: 18789, mode: "local") { state, _ in
            let draft = PrimaryGatewayConnectionDraft(state: state)
            draft.transport = transport
            draft.input = self.savedURL
            draft.sshTarget = "user@saved.example.test"
            if transport == .ssh {
                try self.installService(executable: "openclaw", port: 18791)
            }
            try draft.save()

            var root = OpenClawConfigFile.loadDict()
            #expect((root["gateway"] as? [String: Any])?["mode"] as? String == "local")
            if transport == .ssh {
                let port = RemotePortTunnel.localPort(root: root)
                #expect(port == 18793)
                let reserved = try RemotePortTunnel.configuration().reservedLocalPorts
                #expect(!reserved.contains(18790))
                let edit = PrimaryGatewayConnectionDraft(state: state)
                edit.remotePort = String(port - 1)
                try edit.save()
                root = OpenClawConfigFile.loadDict()
                #expect(RemotePortTunnel.localPort(root: root) != port)
            }
            var gateway = try #require(root["gateway"] as? [String: Any])
            if transport == .ssh {
                gateway["port"] = RemotePortTunnel.localPort(root: root)
            } else {
                var remote = try #require(gateway["remote"] as? [String: Any])
                remote["token"] = "rotated-test-token"
                gateway["remote"] = remote
            }
            root["gateway"] = gateway
            try #require(OpenClawConfigFile.saveDict(root))
            state.applyConfigOverrides(root)
            #expect(state.connectionMode == .remote)
            let reopened = AppState(preview: true)
            let source = try await GatewayEndpointStore._testLiveSourceSnapshot(state: reopened) {}
            #expect(source.mode == .remote)
            if transport == .ssh {
                let tunnel = try RemotePortTunnel.configuration()
                let port = RemotePortTunnel.localPort(root: root)
                #expect(tunnel.reservedLocalPorts == [port, 18791, 18792])
                let preferred = try #require(tunnel.preferredLocalPort)
                #expect(!tunnel.reservedLocalPorts.contains(Int(preferred)))
                try state.setPrimaryGateway(.clear)
                try state.setPrimaryGateway(.clear)
                #expect(state.connectionMode == .unconfigured)
                #expect((OpenClawConfigFile.loadDict()["gateway"] as? [String: Any])?["mode"] as? String == "local")
            } else {
                #expect(source.directRemoteURL?.host == "saved.example.test")
                #expect(reopened.remoteToken == "rotated-test-token")
                state.connectionMode = .local
                await state._testAwaitGatewayConfigSync()
                #expect(AppState(preview: true).connectionMode == .local)
            }
        }
    }

    @Test func explicitClearAfterOnboardingDeferralRemovesMode() async throws {
        try await self.withSavedConnection(remote: [:], localPort: 18789, mode: "local") { _, root in
            let deferred = ConnectionModeResolver.gatewayRoutingFingerprint(root)
            AppDefaults.standard.set(deferred, forKey: primaryGatewayDeferredFingerprintKey)
            let state = AppState(preview: true)
            state._testEnableGatewayConfigSync()
            #expect(state.connectionMode == .unconfigured)
            try state.setPrimaryGateway(.clear)
            #expect((OpenClawConfigFile.loadDict()["gateway"] as? [String: Any])?["mode"] == nil)
        }
    }

    @Test func explicitSSHListenerSurvivesReopenAndRejectedPortChange() async throws {
        try await self.withSavedConnection(remote: [:], localPort: 18789, appPort: "18793", mode: "local") { state, _ in
            func selection(_ port: Int) -> PrimaryGatewayControlConfiguration {
                .ssh(
                    target: "user@saved.example.test", remotePort: 18792, localPort: port,
                    identity: nil, hostKeyPolicy: nil, token: nil, password: nil)
            }
            try state.setPrimaryGateway(selection(18793))
            let tunnel = try RemotePortTunnel.configuration()
            #expect(tunnel.preferredLocalPort == 18793)
            #expect(tunnel.reservedLocalPorts.contains(18789))
            #expect(throws: PrimaryGatewayControlError.self) { try state.setPrimaryGateway(selection(18789)) }
            #expect(RemotePortTunnel.localPort(root: OpenClawConfigFile.loadDict()) == 18793)
        }
    }

    @Test(arguments: ["input", "transport", "ssh-target", "remote-port"])
    func `editing a destination clears the draft credentials without changing the saved connection`(
        field: String) async throws
    {
        try await self.withSavedConnection { state, root in
            let draft = PrimaryGatewayConnectionDraft(state: state)
            switch field {
            case "input": draft.input = "wss://new.example.test"
            case "transport": draft.transport = .ssh
            case "ssh-target": draft.sshTarget = "user@new.example.test:2222"
            default: draft.remotePort = "29876"
            }
            #expect(draft.token.isEmpty)
            #expect(draft.password.isEmpty)
            #expect(state.remoteUrl == self.savedURL)
            #expect(state.remoteToken == "saved-test-token")
            #expect(NSDictionary(dictionary: OpenClawConfigFile.loadDict()["gateway"] as? [String: Any] ?? [:])
                .isEqual(to: root["gateway"] as? [String: Any] ?? [:]))
        }
    }

    @Test(arguments: ["token", "password"], [false, true])
    func `trusted code import saves its endpoint and pin with ordinary authentication`(
        auth: String, encoded: Bool) async throws
    {
        try await self.withSavedConnection { state, _ in
            let draft = PrimaryGatewayConnectionDraft(state: state)
            let code = """
            {"url":"wss://new.example.test:19876/gateway","tlsFingerprint":"\(self.pin)",
             "bootstrapToken":"unused-bootstrap-test-token"}
            """
            draft.input = encoded ? Data(code.utf8).base64EncodedString()
                .replacingOccurrences(of: "+", with: "-")
                .replacingOccurrences(of: "/", with: "_")
                .replacingOccurrences(of: "=", with: "") : code
            if auth == "token" { draft.token = "new-test-token" }
            else { draft.password = "new-test-password" }

            try draft.save()

            let root = OpenClawConfigFile.loadDict()
            #expect(GatewayRemoteConfig.resolveUrlString(root: root) == "wss://new.example.test:19876/gateway")
            #expect(GatewayRemoteConfig.resolveTokenString(root: root) == (auth == "token" ? "new-test-token" : nil))
            #expect(GatewayRemoteConfig.resolvePasswordString(root: root) ==
                (auth == "password" ? "new-test-password" : nil))
            #expect(GatewayRemoteConfig.resolveTLSFingerprint(root: root) == self.pin)
        }
    }

    @Test func `saving an unchanged direct address retains its device-token route key`() async throws {
        try await self.withSavedConnection { state, root in
            let before = GatewayDiscoveryPreferences.deviceAuthGatewayID(root: root)
            let draft = PrimaryGatewayConnectionDraft(state: state)
            try draft.save()
            let after = OpenClawConfigFile.loadDict()
            #expect(GatewayRemoteConfig.resolveUrlString(root: after) == self.savedURL)
            #expect(GatewayDiscoveryPreferences.deviceAuthGatewayID(root: after) == before)
            #expect(GatewayRemoteConfig.resolveTokenString(root: after) == "saved-test-token")
            #expect(GatewayRemoteConfig.resolvePasswordString(root: after) == "saved-test-password")
            #expect(GatewayRemoteConfig.resolveTLSFingerprint(root: after) == self.pin)
        }
    }

    @Test func `legacy SSH port is preserved when editing only authentication`() async throws {
        try await self.withSavedConnection(remote: [
            "transport": "ssh", "sshTarget": "user@saved.example.test:2222",
            "url": "ws://127.0.0.1:29876", "token": "saved-test-token",
        ]) { state, root in
            let before = GatewayDiscoveryPreferences.deviceAuthGatewayID(root: root)
            let draft = PrimaryGatewayConnectionDraft(state: state)
            #expect(draft.remotePort == "29876")
            draft.token = "replacement-test-token"
            try draft.save()
            let after = OpenClawConfigFile.loadDict()
            #expect(GatewayRemoteConfig.resolveRemotePort(root: after) == 29876)
            #expect(GatewayDiscoveryPreferences.deviceAuthGatewayID(root: after) == before)
        }
    }

    @Test func editingSSHDetailsPreservesRemotePasswordReference() async throws {
        let reference = ["source": "exec", "provider": "vault", "id": "gateway-password"]
        try await self.withSavedConnection(remote: [
            "transport": "ssh", "sshTarget": "user@saved.example.test",
            "url": "ws://127.0.0.1:29876", "password": reference,
        ]) { state, _ in
            let draft = PrimaryGatewayConnectionDraft(state: state)
            draft.identity = "/tmp/test-identity"
            draft.password = "discarded-edit"
            draft.password = ""
            try draft.save()
            let gateway = OpenClawConfigFile.loadDict()["gateway"] as? [String: Any]
            let remote = gateway?["remote"] as? [String: Any]
            #expect(remote?["sshIdentity"] as? String == draft.identity)
            #expect(remote?["password"] as? [String: String] == reference)
        }
    }

    @Test(arguments: ["token", "password"])
    func `another plaintext credential does not silently replace an untouched credential reference`(
        referenceField: String) async throws
    {
        var remote: [String: Any] = [
            "transport": "direct", "url": self.savedURL,
            "token": "saved-test-token", "password": "saved-test-password",
        ]
        remote[referenceField] = ["source": "env", "provider": "default", "id": "SYNTHETIC_GATEWAY_SECRET"]
        try await self.withSavedConnection(remote: remote) { state, root in
            let draft = PrimaryGatewayConnectionDraft(state: state)
            #expect(throws: Error.self) { try draft.save() }
            #expect(NSDictionary(dictionary: OpenClawConfigFile.loadDict()["gateway"] as? [String: Any] ?? [:])
                .isEqual(to: root["gateway"] as? [String: Any] ?? [:]))
        }
    }

    @Test(arguments: [29876, 29875], [false, true])
    func `SSH credential edits retain separate local and remote port settings`(
        localGatewayPort: Int, hostsLocalGateway: Bool) async throws
    {
        try await self.withSavedConnection(remote: [
            "transport": "ssh", "sshTarget": "user@saved.example.test:2222",
            "url": "ws://127.0.0.1:29876", "remotePort": 18789, "token": "saved-test-token",
        ], localPort: localGatewayPort, hostsLocalGateway: hostsLocalGateway) { state, before in
            let draft = PrimaryGatewayConnectionDraft(state: state)
            #expect(draft.remotePort == "18789")
            draft.token = "replacement-test-token"

            try draft.save()

            let root = OpenClawConfigFile.loadDict()
            #expect(OpenClawConfigFile.gatewayPort(root: root) == localGatewayPort)
            #expect(GatewayRemoteConfig.resolveUrlString(root: root) == "ws://127.0.0.1:29876")
            let tunnel = try RemotePortTunnel.configuration()
            #expect(tunnel.preferredLocalPort == 29876)
            #expect(GatewayRemoteConfig.resolveRemotePort(root: root) == 18789)
            #expect(GatewayRemoteConfig.resolveTokenString(root: root) == "replacement-test-token")
            #expect(GatewayDiscoveryPreferences.deviceAuthGatewayID(root: root) ==
                GatewayDiscoveryPreferences.deviceAuthGatewayID(root: before))
        }
    }

    @Test(arguments: [18789, 29875, 65535])
    func `switching from direct to SSH preserves the hosted local Gateway port`(localGatewayPort: Int) async throws {
        try await self.withSavedConnection(localPort: localGatewayPort, hostsLocalGateway: true) { state, _ in
            let draft = PrimaryGatewayConnectionDraft(state: state)
            draft.transport = .ssh
            draft.sshTarget = "user@new.example.test:2222"
            #expect(draft.remotePort == "18789")
            draft.token = "new-test-token"

            try draft.save()

            let root = OpenClawConfigFile.loadDict()
            #expect(state.hostsLocalGatewayWithRemotePrimary)
            #expect(OpenClawConfigFile.gatewayPort(root: root) == localGatewayPort)
            #expect(RemotePortTunnel.localPort(root: root) != localGatewayPort)
            #expect(GatewayRemoteConfig.resolveRemotePort(root: root) == 18789)
            #expect(GatewayRemoteConfig.resolveTokenString(root: root) == "new-test-token")
            #expect(GatewayRemoteConfig.resolvePasswordString(root: root) == nil)
        }
    }

    @Test(arguments: ["ws://127.0.0.1:29876", "wss://localhost:29876"])
    func `switching from SSH to direct requires a trusted replacement address`(tunnelURL: String) async throws {
        try await self.withSavedConnection(remote: [
            "transport": "ssh", "sshTarget": "user@saved.example.test:2222",
            "url": tunnelURL, "remotePort": 18789, "token": "saved-test-token",
        ]) { state, before in
            let draft = PrimaryGatewayConnectionDraft(state: state)
            draft.transport = .direct
            #expect(draft.input.isEmpty)
            #expect(throws: Error.self) { try draft.save() }
            #expect(NSDictionary(dictionary: OpenClawConfigFile.loadDict()["gateway"] as? [String: Any] ?? [:])
                .isEqual(to: before["gateway"] as? [String: Any] ?? [:]))

            draft.input = "wss://new.example.test/"
            draft.token = "new-test-token"
            try draft.save()

            let root = OpenClawConfigFile.loadDict()
            #expect(GatewayRemoteConfig.resolveTransport(root: root) == .direct)
            #expect(GatewayRemoteConfig.resolveUrlString(root: root) == "wss://new.example.test")
            #expect(GatewayRemoteConfig.resolveTokenString(root: root) == "new-test-token")
        }
    }

    @Test(arguments: [false, true])
    func `SSH host-key policy changes only when its SSH target changes`(changesTarget: Bool) async throws {
        try await self.withSavedConnection(remote: [
            "transport": "ssh", "sshTarget": "user@saved.example.test:2222",
            "url": "ws://127.0.0.1:18789", "sshHostKeyPolicy": "openssh", "token": "saved-test-token",
        ]) { state, _ in
            let draft = PrimaryGatewayConnectionDraft(state: state)
            if changesTarget { draft.sshTarget = "user@new.example.test:2222" }
            else { draft.remotePort = "29876" }
            try draft.save()
            let root = OpenClawConfigFile.loadDict()
            #expect(CommandResolver.connectionSettings(configRoot: root).sshHostKeyPolicy ==
                (changesTarget ? .strict : .openssh))
            #expect(GatewayRemoteConfig.resolveTokenString(root: root) == nil)
        }
    }

    @Test func `opening after a file edit reads one complete canonical destination and auth bundle`() async throws {
        try await self.withSavedConnection { state, _ in
            var edited = OpenClawConfigFile.loadDict()
            edited["gateway"] = ["mode": "remote", "remote": [
                "transport": "direct", "url": "wss://other.example.test/",
                "token": "other-test-token", "password": "other-test-password",
                "tlsFingerprint": String(repeating: "b", count: 64),
            ]]
            try #require(OpenClawConfigFile.saveDict(edited))
            #expect(state.remoteUrl == self.savedURL)
            let draft = PrimaryGatewayConnectionDraft(state: state)
            #expect(draft.input == "wss://other.example.test/")
            #expect(draft.token == "other-test-token")
            #expect(draft.password == "other-test-password")
            try draft.save()
            #expect(state.remoteUrl == "wss://other.example.test/")
            #expect(GatewayRemoteConfig.resolveTLSFingerprint(root: OpenClawConfigFile.loadDict()) ==
                String(repeating: "b", count: 64))
        }
    }
}
