import Foundation
import Testing
@testable import OpenClaw
@testable import OpenClawKit

/// A saved v1 pairing whose claw was upgraded, unlinked or reported gone without proof.
@MainActor
struct OpenClawIDUpgradeTests {
    private typealias JSON = OpenClawIDCanonicalJSON

    private static let upgraded = OpenClawIDRetirementError.retired(
        .upgraded(successorClawID: String(repeating: "b", count: 32)))

    /// The 410 bodies the TypeScript protocol package signed.
    private struct Vectors {
        let hostname: String
        let clawID: String
        let gatewayKey: String
        let bindingSequence: Int64
        let origin: URL
        let bodies: [String: Data]

        init() throws {
            let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
                .appendingPathComponent("../../../../packages/openclaw-id-protocol/fixtures/v2/retirement.json")
                .standardizedFileURL
            let root = try JSON.parse(Data(contentsOf: url)).fields(["description", "pin", "cases"])
            let pin = try root["pin"]!.fields(["audience", "hostname", "clawId", "bindingSeq", "gatewayKey"])
            self.hostname = try pin["hostname"]!.text()
            self.clawID = try pin["clawId"]!.text()
            self.gatewayKey = try pin["gatewayKey"]!.text()
            self.bindingSequence = try pin["bindingSeq"]!.number()
            self.origin = try #require(URL(string: pin["audience"]!.text()))
            self.bodies = try Dictionary(uniqueKeysWithValues: root["cases"]!.list().map { item in
                let fields = try item.fields(["name", "response", "expected"])
                return try (fields["name"]!.text(), fields["response"]!.encoded)
            })
        }
    }

    private actor Discovery: OpenClawIDNodeEnrollmentHTTP {
        let gone: Data
        let addressProtocol: String?
        private(set) var descriptorReads = 0

        init(gone: Data, addressProtocol: String? = "v2") {
            self.gone = gone
            self.addressProtocol = addressProtocol
        }

        func send(_ request: URLRequest) async throws -> OpenClawIDNodeEnrollmentHTTPResponse {
            let path = request.url?.path ?? ""
            if path.hasSuffix("/protocol") {
                guard let addressProtocol else { return .init(status: 404, body: Data("{}".utf8)) }
                return .init(status: 200, body: Data(#"{"protocol":"\#(addressProtocol)"}"#.utf8))
            }
            self.descriptorReads += 1
            return .init(status: 410, body: self.gone)
        }
    }

    /// One isolated Mac: preferences, a trust database that pinned the claw, and scripted Discovery.
    private final class Rig {
        let vectors: Vectors
        let suite = "ocid-upgrade-\(UUID().uuidString)"
        let defaults: UserDefaults
        let directory: URL
        let http: Discovery
        let device: MacOpenClawIDDevice
        let store: MacOpenClawIDDeviceStore

        @MainActor
        init(
            _ name: String,
            node: Bool = true,
            memberRole: String? = nil,
            addressProtocol: String? = "v2") async throws
        {
            self.vectors = try Vectors()
            self.defaults = try #require(UserDefaults(suiteName: self.suite))
            self.directory = FileManager.default.temporaryDirectory.appendingPathComponent(self.suite)
            self.http = try Discovery(gone: #require(self.vectors.bodies[name]), addressProtocol: addressProtocol)
            self.device = MacOpenClawIDDevice(
                hostname: self.vectors.hostname,
                clawID: self.vectors.clawID,
                discoveryOrigin: self.vectors.origin,
                deviceEnrollmentID: UUID(),
                nodeEnrollmentID: node ? UUID() : nil,
                approvedWith: memberRole == nil ? .device : .invite,
                memberRole: memberRole,
                memberAccountID: memberRole == nil ? nil : "acct_member")
            self.store = Self.store(self.defaults, self.directory, self.http)
            self.store.save(self.device)
            self.store.saveSession(.init(
                token: "ds_fixture", accountID: "acct_member", email: nil, expiresAt: .max))
            let trust = OpenClawIDNodeNativeTrustStore(
                databaseURL: self.store.databaseURL,
                enrollmentID: self.device.deviceEnrollmentID,
                assertCurrent: {})
            try await trust.observe(hostname: self.vectors.hostname, state: .init(
                clawID: self.vectors.clawID,
                rootFingerprint: "fp:" + String(repeating: "0", count: 64),
                bindingSequence: self.vectors.bindingSequence,
                snapshotSequence: 1,
                snapshotIssuedAt: 1,
                snapshotBindingSequence: self.vectors.bindingSequence,
                snapshotGatewayKey: self.vectors.gatewayKey,
                bindingGatewayKey: self.vectors.gatewayKey))
            await trust.close()
        }

        @MainActor
        static func store(
            _ defaults: UserDefaults, _ directory: URL, _ http: Discovery) -> MacOpenClawIDDeviceStore
        {
            MacOpenClawIDDeviceStore(
                defaults: defaults,
                databaseURL: directory.appendingPathComponent("trust.sqlite"),
                sessionStorage: MacOpenClawIDV2SessionTests.Storage(),
                http: http)
        }

        /// The same Mac after quitting and opening the app.
        @MainActor
        func restarted() -> MacOpenClawIDDeviceStore {
            Self.store(self.defaults, self.directory, self.http)
        }

        @MainActor
        func check(_ store: MacOpenClawIDDeviceStore? = nil) async throws {
            let store = store ?? self.store
            let trust = OpenClawIDNodeNativeTrustStore(
                databaseURL: store.databaseURL, enrollmentID: self.device.deviceEnrollmentID, assertCurrent: {})
            let hasNode = self.device.nodeEnrollmentID != nil
            _ = try await store.checkPairing(
                self.device,
                peer: OpenClawIDNodeIdentity(seed: Data(repeating: 1, count: 32)),
                store: trust,
                node: { try hasNode ? OpenClawIDNodeIdentity(seed: Data(repeating: 2, count: 32)) : nil })
        }

        func cleanUp() {
            self.defaults.removePersistentDomain(forName: self.suite)
            try? FileManager.default.removeItem(at: self.directory)
        }
    }

    @Test func `an upgraded claw is explained once and never asked again`() async throws {
        let rig = try await Rig("upgraded")
        defer { rig.cleanUp() }
        await #expect(throws: Self.upgraded) { try await rig.check() }
        #expect(await rig.http.descriptorReads == 1)
        for _ in 0..<5 {
            await #expect(throws: Self.upgraded) { try await rig.check() }
        }
        #expect(await rig.http.descriptorReads == 1)
        #expect(rig.store.load() == rig.device)
        #expect(MacNodeModeCoordinator.nodeGatewayConnectionPausesRetry(Self.upgraded))
        let expected = MacOpenClawIDConnectionIssue.upgraded(
            claw: rig.device.hostname, member: false, ranTools: true, requestEnded: false)
        #expect(MacOpenClawIDConnectionIssue.current(Self.upgraded, store: rig.store) == expected)
        let restarted = rig.restarted()
        #expect(MacOpenClawIDConnectionIssue.visible(restarted) == expected)
        await #expect(throws: Self.upgraded) { try await rig.check(restarted) }
        #expect(await rig.http.descriptorReads == 1)
        #expect(expected.action == .reconnect && expected.secondaryAction == .removePairing)
        #expect(expected.details.contains { $0.contains("ran tools") })
    }

    @Test func `an upgraded claw never falls back to v1`() async throws {
        let rig = try await Rig("upgraded")
        defer { rig.cleanUp() }
        #expect(!rig.store.requiresV2(hostname: rig.device.hostname, clawID: "another"))
        await #expect(throws: Self.upgraded) { try await rig.check() }
        #expect(rig.store.holdsV2)
        #expect(rig.store.requiresV2(hostname: rig.device.hostname, clawID: "another"))
    }

    @Test func `a member is told about the owner instead of a recovery kit`() async throws {
        let rig = try await Rig("upgraded", node: false, memberRole: "operator")
        defer { rig.cleanUp() }
        await #expect(throws: Self.upgraded) { try await rig.check() }
        let issue = try #require(MacOpenClawIDConnectionIssue.visible(rig.store))
        #expect(issue.message.contains("new invite"))
        #expect(!issue.message.contains("recovery kit"))
        #expect(issue.details.isEmpty)
    }

    @Test func `an unlinked claw offers local removal or another claw`() async throws {
        let rig = try await Rig("unlinked")
        defer { rig.cleanUp() }
        await #expect(throws: OpenClawIDRetirementError.retired(.unlinked)) { try await rig.check() }
        let issue = try #require(MacOpenClawIDConnectionIssue.visible(rig.restarted()))
        #expect(issue == .unlinked(claw: rig.device.hostname))
        #expect(issue.action == .removePairing && issue.secondaryAction == .connectAnother)
    }

    @Test(arguments: [
        "tampered succession", "succession for another hostname", "succession for another predecessor",
        "succession from another signer", "unlink from another signer", "no signed evidence",
    ])
    func `an unproven 410 changes nothing and keeps checking`(name: String) async throws {
        let rig = try await Rig(name)
        defer { rig.cleanUp() }
        for _ in 0..<2 {
            await #expect(throws: OpenClawIDRetirementError.unverified) { try await rig.check() }
        }
        #expect(await rig.http.descriptorReads == 2)
        #expect(rig.store.load() == rig.device)
        #expect(rig.store.retirement() == nil)
        #expect(MacOpenClawIDConnectionIssue.visible(rig.store) == .unverified(claw: rig.device.hostname))
        #expect(MacOpenClawIDConnectionIssue.visible(rig.restarted()) == nil)
        #expect(!MacNodeModeCoordinator.nodeGatewayConnectionPausesRetry(OpenClawIDRetirementError.unverified))
    }

    @Test func `an unknown address protocol asks for an update and keeps the pairing`() async throws {
        let rig = try await Rig("upgraded", addressProtocol: "v3")
        defer { rig.cleanUp() }
        await #expect(throws: Self.upgraded) { try await rig.check() }
        let issue = MacOpenClawIDConnectionIssue.visible(rig.restarted())
        #expect(issue == .updateRequired(claw: rig.device.hostname, retired: true))
        #expect(issue?.action == .update && issue?.secondaryAction == .removePairing)
        #expect(MacOpenClawIDConnectionIssue.updateRequired(claw: "claw").secondaryAction == nil)
        #expect(rig.store.load() == rig.device)
    }

    @Test func `a dead claw is removed locally without reaching it`() async throws {
        let rig = try await Rig("upgraded")
        defer { rig.cleanUp() }
        await #expect(throws: Self.upgraded) { try await rig.check() }
        let reads = await rig.http.descriptorReads
        await rig.store.remove(
            rig.device, origin: .here, stopRoute: {}, deselectNode: {}, forgetKeys: { _ in }, clearPrimary: {})
        #expect(await rig.http.descriptorReads == reads)
        #expect(rig.store.load() == nil)
        #expect(rig.store.lastRemoval()?.origin == .here)
        #expect(MacOpenClawIDConnectionIssue.visible(rig.restarted()) == nil)
        #expect(MacOpenClawIDIssueActions.removalMessage.contains("only removes the saved pairing on this Mac"))
    }

    @Test func `the old pairing survives a new one until it is saved, then tools are offered`() async throws {
        let rig = try await Rig("upgraded")
        defer { rig.cleanUp() }
        await #expect(throws: Self.upgraded) { try await rig.check() }
        var next = MacOpenClawIDDevice(
            hostname: rig.device.hostname,
            clawID: String(repeating: "b", count: 32),
            discoveryOrigin: rig.device.discoveryOrigin,
            deviceEnrollmentID: UUID(),
            nodeEnrollmentID: nil,
            approvedWith: .recoveryV2,
            ownerAccountID: "acct_owner")
        try rig.store.stageRecovery(next)
        let restarted = rig.restarted()
        #expect(restarted.load() == rig.device)
        #expect(MacOpenClawIDConnectionIssue.visible(restarted) == .accessUnconfirmed(claw: next.hostname))
        restarted.clearPendingRecovery(next.deviceEnrollmentID)
        #expect(restarted.load() == rig.device)
        #expect(MacOpenClawIDConnectionIssue.visible(restarted)?.action == .reconnect)

        restarted.save(next)
        #expect(restarted.retirement() == nil)
        #expect(MacOpenClawIDConnectionIssue.blocking(restarted) == nil)
        let offered = rig.restarted()
        #expect(MacOpenClawIDConnectionIssue.visible(offered) == .toolsOff(claw: next.hostname))
        // The offer never stands in for a working or failing dashboard.
        #expect(MacOpenClawIDConnectionIssue.blocking(offered) == nil)
        #expect(MacOpenClawIDConnectionIssue.current(OpenClawIDNodeTransportError.closed, store: offered) ==
            .clawUnreachable(claw: next.hostname))
        offered.reconnect.setToolsOffer(hostname: nil)
        let declined = rig.restarted()
        #expect(MacOpenClawIDConnectionIssue.visible(declined) == nil)
        // Settings keeps its own "Use this Mac for tools…" for this device.
        #expect(OpenClawIDSettingsModel.enrolledPresentation(next, device: "Mac", needsSignIn: false) ==
            .remoteOwner(claw: next.hostname, needsSignIn: false))
        next.nodeEnrollmentID = UUID()
        offered.save(next)
        #expect(MacOpenClawIDConnectionIssue.visible(offered) == nil)
    }

    static let studioCommands = [
        "browser.proxy", "browser.proxy.upload.v1", "camera.clip", "camera.list", "camera.ptz.control",
        "camera.ptz.status", "camera.snap", "computer.act", "dir.fetch", "dir.list", "file.create", "file.fetch",
        "file.stat", "file.write", "fs.listDir", "google.oauth.loopback", "location.get", "mcp.tools.call.v1",
        "ollama.chat", "ollama.models", "screen.record", "screen.snapshot", "system.execApprovals.get",
        "system.execApprovals.set", "system.notify", "system.run", "system.run.prepare", "system.which",
        "terminal.upload", "workspace.memory", "workspace.skills",
    ]

    @Test func `a tools request names every kind of access it asks for`() {
        let access = OpenClawIDToolsAccess(commands: Self.studioCommands)
        #expect(access.commands.count == 31 && access.other.isEmpty)
        #expect(access.groups == [
            .run, .approvals, .control, .screen, .camera, .location, .files, .browser, .notifications,
            .localModels, .mcp, .workspace, .googleSignIn,
        ])
        for (command, group) in [
            ("agent.cli.claude.run.v1", OpenClawIDToolsAccess.Group.run),
            ("anthropic.claude.terminal.start.v1", .run), ("anthropic.claude.sessions.read.v1", .sessions),
        ] {
            #expect(OpenClawIDToolsAccess(commands: [command]).groups == [group])
        }
        // A command this app has no words for is shown by name instead of dropped.
        let unknown = OpenClawIDToolsAccess(commands: ["system.which", "worker.sandbox.exec.v1"])
        #expect(unknown.groups == [.run] && unknown.other == ["worker.sandbox.exec.v1"])
    }

    @Test(arguments: ["upgraded", "no signed evidence"])
    func `only the selected claw's own state explains its connection`(name: String) async throws {
        let rig = try await Rig(name)
        defer { rig.cleanUp() }
        await #expect(throws: OpenClawIDRetirementError.self) { try await rig.check() }
        let claw = "wss://\(rig.device.hostname)"
        let shown = MacOpenClawIDConnectionIssue.ofPrimary(
            mode: .remote, remoteUrl: claw, transport: .direct, store: rig.store)
        #expect(shown != nil && shown == MacOpenClawIDConnectionIssue.visible(rig.store))
        #expect(MacOpenClawIDConnectionIssue.ofPrimary(
            mode: .remote, remoteUrl: "wss://other.example.test", transport: .direct, store: rig.store) == nil)
        #expect(MacOpenClawIDConnectionIssue.ofPrimary(
            mode: .remote, remoteUrl: claw, transport: .ssh, store: rig.store) == nil)
        #expect(MacOpenClawIDConnectionIssue.ofPrimary(
            mode: .local, remoteUrl: claw, transport: .direct, store: rig.store) == nil)
    }

    @Test func `a late check of the replaced pairing does not touch the new one`() async throws {
        let rig = try await Rig("upgraded")
        defer { rig.cleanUp() }
        let next = MacOpenClawIDDevice(
            hostname: rig.device.hostname,
            clawID: String(repeating: "b", count: 32),
            discoveryOrigin: rig.device.discoveryOrigin,
            deviceEnrollmentID: UUID(),
            nodeEnrollmentID: nil,
            approvedWith: .recoveryV2,
            ownerAccountID: "acct_owner")
        rig.store.save(next)
        for error in [Self.upgraded, .unverified, .updateRequired] {
            await rig.store.recordRouteCheck(error, of: rig.device)
            #expect(MacOpenClawIDConnectionIssue.visible(rig.store) == nil)
        }
        await rig.store.recordRouteCheck(OpenClawIDRetirementError.updateRequired, of: next)
        await rig.store.recordRouteCheck(nil, of: rig.device)
        #expect(MacOpenClawIDConnectionIssue.visible(rig.store) == .updateRequired(claw: next.hostname))
        #expect(rig.store.load() == next)
    }

    @Test func `a request that ended unanswered says so after a restart`() async throws {
        let rig = try await Rig("upgraded")
        defer { rig.cleanUp() }
        await #expect(throws: Self.upgraded) { try await rig.check() }
        rig.store.reconnect.requestStarted(hostname: rig.device.hostname)
        let expired = "Your last request expired. Start a new one."
        #expect(MacOpenClawIDConnectionIssue.visible(rig.store)?.details.contains(expired) == false)
        #expect(MacOpenClawIDConnectionIssue.visible(rig.restarted())?.details.contains(expired) == true)
        rig.store.reconnect.requestClosed(answered: true)
        #expect(MacOpenClawIDConnectionIssue.visible(rig.restarted())?.details.contains(expired) == false)
    }

    @Test func `a member request waiting for the owner is visible after a restart`() async throws {
        let rig = try await Rig("upgraded", node: false, memberRole: "operator")
        defer { rig.cleanUp() }
        await #expect(throws: Self.upgraded) { try await rig.check() }
        rig.store.savePendingJoin(.init(
            hostname: rig.device.hostname,
            clawID: String(repeating: "b", count: 32),
            rootFingerprint: "digest",
            discoveryOrigin: rig.device.discoveryOrigin,
            deviceEnrollmentID: UUID(),
            accountID: "acct_member",
            requestedAt: Date(),
            comparisonCode: "ABCD-EFGH"))
        let issue = MacOpenClawIDConnectionIssue.visible(rig.restarted())
        #expect(issue == .waitingForOwner(claw: rig.device.hostname))
        #expect(issue?.action == .viewRequest)
    }

    @Test func `the dashboard and menu offer the same next step`() {
        let issues: [MacOpenClawIDConnectionIssue] = [
            .upgraded(claw: "claw", member: false, ranTools: true, requestEnded: true), .unlinked(claw: "claw"),
            .updateRequired(claw: "claw", retired: true), .waitingForOwner(claw: "claw"), .accessUnconfirmed(claw: "claw"),
        ]
        for issue in issues {
            let copy = DashboardManager.failureCopy(error: Self.upgraded, joinedClaw: true, issue: issue)
            #expect(copy.title == issue.title && copy.message == issue.message)
            let buttons = DashboardFailurePage.buttons(for: issue)
            #expect(buttons?.contains("action:'\(issue.action.rawValue)'") == true)
            let menu = StatusMenuDescriptor.build(from: .init(
                connection: .degraded, openClawIDSignInEnded: true, openClawIDIssue: issue))
            let ids = menu.sections.flatMap(\.entries).map(\.id)
            #expect(ids.contains("openclaw-id.\(issue.action.rawValue)"))
            #expect(!ids.contains("action.openClawIDSignInAgain"))
        }
        #expect(DashboardFailurePage.buttons(for: .unverified(claw: "claw")) == nil)
        #expect(DashboardFailurePage.buttons(for: .clawUnreachable(claw: "claw")) == nil)
    }

    @Test func `existing connection states stay distinct`() {
        let errors: [Error] = [
            OpenClawIDDeviceRouteError.signInRequired, OpenClawIDDeviceRouteError.renewalUnavailable,
            OpenClawIDNodeTransportError.closed, OpenClawIDRetirementError.unverified,
        ]
        let titles = errors.compactMap { MacOpenClawIDConnectionIssue($0, claw: "claw")?.title }
        #expect(Set(titles).count == errors.count)
    }
}
