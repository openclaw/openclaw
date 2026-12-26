import Foundation
import Testing
@testable import OpenClaw
@testable import OpenClawKit

@MainActor
struct OpenClawIDRemovalTests {
    static let now = Date(timeIntervalSince1970: 1_800_000_000)

    @Test(arguments: [MacOpenClawIDRemoval.Origin.here, .elsewhere], [MacOpenClawIDDevice.Approval.device, .recoveryV2])
    func `removal retires local state and new enrollment clears recovery`(
        origin: MacOpenClawIDRemoval.Origin,
        approval: MacOpenClawIDDevice.Approval) async throws
    {
        let suite = "ocid-removal-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = MacOpenClawIDDeviceStore(
            defaults: defaults, databaseURL: URL(fileURLWithPath: "/unused.sqlite"))
        let device = try MacOpenClawIDDevice(
            hostname: "studio.example.test",
            clawID: "fixture",
            discoveryOrigin: #require(URL(string: "https://id.example.test")),
            deviceEnrollmentID: UUID(),
            nodeEnrollmentID: nil,
            approvedWith: approval)
        store.save(device)
        var effects: [String] = []
        await store.remove(
            device,
            origin: origin,
            now: Self.now,
            stopRoute: { effects.append("route") },
            deselectNode: { effects.append("node") },
            forgetKeys: { retired in
                #expect(retired == device)
                effects.append("keys")
            },
            clearPrimary: { effects.append("primary") })
        #expect(effects == ["route", "node", "primary", "keys"])
        #expect(store.load() == nil)
        let restarted = MacOpenClawIDDeviceStore(defaults: defaults, databaseURL: store.databaseURL)
        #expect(restarted.lastRemoval() == .init(hostname: device.hostname, date: Self.now, origin: origin))
        #expect(restarted.lastRemoval()?.shortName == "studio")
        restarted.save(device)
        #expect(restarted.load() == device)
        #expect(restarted.lastRemoval() == nil)
    }

    @Test func `an owner device and removal saved before member devices still load`() throws {
        let suite = "ocid-stored-before-members-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let device = UUID()
        let node = UUID()
        // The exact preference shapes main wrote before this change: no member fields.
        defaults.set([
            "hostname": "studio.example.test", "clawID": "fixture", "discoveryOrigin": "https://id.example.test",
            "deviceEnrollmentID": device.uuidString, "nodeEnrollmentID": node.uuidString, "approvedWith": "device",
        ], forKey: "openclaw.mac.openClawID.device")
        let store = MacOpenClawIDDeviceStore(defaults: defaults, databaseURL: URL(fileURLWithPath: "/unused.sqlite"))
        let loaded = try #require(store.load())
        #expect(loaded.deviceEnrollmentID == device && loaded.nodeEnrollmentID == node)
        #expect(loaded.approvedWith == .device && loaded.memberRole == nil && loaded.memberAccountID == nil)
        #expect(loaded.admission == .owner)
        #expect(store.pendingJoin() == nil)
        defaults.set([
            "hostname": "studio.example.test", "shortName": "studio", "timestamp": Self.now.timeIntervalSince1970,
            "origin": "elsewhere",
        ], forKey: "openclaw.mac.openClawID.lastRemoval")
        let removal = try #require(store.lastRemoval())
        #expect(!removal.member)
        #expect(removal.dashboardMessage(now: Self.now).contains("recovery kit"))
    }

    @Test func `a removed member is sent to their other devices or a new invite, not a recovery kit`() async throws {
        let suite = "ocid-member-removal-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = MacOpenClawIDDeviceStore(defaults: defaults, databaseURL: URL(fileURLWithPath: "/unused.sqlite"))
        let member = try MacOpenClawIDDevice(
            hostname: "team.example.test", clawID: "fixture",
            discoveryOrigin: #require(URL(string: "https://id.example.test")), deviceEnrollmentID: UUID(),
            nodeEnrollmentID: nil, approvedWith: .invite, memberRole: "operator")
        store.save(member)
        #expect(store.load() == member)
        #expect(store.load()?.admission == .member)
        await store.remove(
            member, origin: .elsewhere, now: Self.now, stopRoute: {}, deselectNode: {}, forgetKeys: { _ in },
            clearPrimary: {})
        let removal = try #require(
            MacOpenClawIDDeviceStore(defaults: defaults, databaseURL: store.databaseURL).lastRemoval())
        #expect(removal.member)
        #expect(removal.dashboardMessage(now: Self.now).contains("another of your devices"))
        #expect(removal.dashboardMessage(now: Self.now).contains("new invite"))
        #expect(!removal.dashboardMessage(now: Self.now).contains("recovery kit"))
        #expect(!removal.settingsMessage(now: Self.now).contains("recovery kit"))
    }

    enum AddressLookup: Sendable, CaseIterable {
        case v2, unknown, unsupported, failed

        var response: (status: Int, body: String) {
            switch self {
            case .v2: (200, #"{"protocol":"v2"}"#)
            case .unknown: (404, "{}")
            case .unsupported: (200, #"{"protocol":"v3"}"#)
            case .failed: (503, "{}")
            }
        }
    }

    @Test(arguments: [
        (200, "member-account", AddressLookup.v2), (200, "member-account", .unknown),
        (200, "member-account", .unsupported), (200, "member-account", .failed),
        (503, "member-account", .v2), (200, "other-account", .v2),
    ])
    func `a member route retires its selection only when its own account no longer lists the claw`(
        status: Int,
        sessionAccount: String,
        address: AddressLookup) async throws
    {
        let suite = "ocid-member-delisted-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let http = AccessibleClaws(status: status, address: address.response)
        let store = MacOpenClawIDDeviceStore(
            defaults: defaults,
            databaseURL: URL(fileURLWithPath: "/unused.sqlite"),
            sessionStorage: MacOpenClawIDV2SessionTests.Storage(),
            http: http)
        let origin = try #require(URL(string: "https://discovery.example.test"))
        let member = MacOpenClawIDDevice(
            hostname: "claw.example.test", clawID: "test-claw", discoveryOrigin: origin,
            deviceEnrollmentID: UUID(), nodeEnrollmentID: nil, approvedWith: .recoveryV2,
            memberRole: "operator", memberAccountID: "member-account")
        store.save(member)
        let channel = try MacNodeOpenClawIDTransportTests.v2Channel(
            keys: OpenClawIDV2Keys(), serverByte: "ab", role: .member, accountID: "member-account")
        store.saveSession(.init(token: "ds_member", accountID: sessionAccount, email: nil, expiresAt: .max))
        let route = MacOpenClawIDV2Route(
            store: store,
            device: member,
            channel: channel,
            retire: { device in
                await store.remove(
                    device, origin: .elsewhere, now: Self.now, stopRoute: {}, deselectNode: {},
                    forgetKeys: { _ in }, clearPrimary: {})
            })
        if address == .unsupported || address == .failed {
            // Neither answer shows the pairing ended, so the Mac keeps it and its keys.
            if address == .failed {
                await #expect(throws: OpenClawIDNodeEnrollmentError.discoveryRejected(503)) {
                    try await route.resolve()
                }
            } else {
                await #expect(throws: OpenClawIDRetirementError.updateRequired) { try await route.resolve() }
            }
            #expect(store.load() == member)
            #expect(store.lastRemoval() == nil)
        } else if status == 200, sessionAccount == "member-account" {
            await #expect(throws: OpenClawIDNodeEnrollmentError.notAdmitted) { try await route.resolve() }
            #expect(store.load() == nil)
            #expect(store.lastRemoval() == .init(
                hostname: member.hostname, date: Self.now, origin: .elsewhere, member: true))
            await #expect(throws: CancellationError.self) { try await route.resolve() }
        } else {
            #expect(try await route.resolve().route.serverKey == channel.route.serverKey)
            #expect(store.load() == member)
            #expect(store.lastRemoval() == nil)
        }
        #expect(await http.requests == (sessionAccount == "member-account" ? 1 : 0))
    }

    @Test func `remote removal retires the current node key rather than the route capture`() async throws {
        let suite = "ocid-stale-node-removal-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = MacOpenClawIDDeviceStore(defaults: defaults, databaseURL: URL(fileURLWithPath: "/unused.sqlite"))
        let captured = try MacOpenClawIDDevice(
            hostname: "studio.example.test", clawID: "fixture",
            discoveryOrigin: #require(URL(string: "https://id.example.test")), deviceEnrollmentID: UUID(),
            nodeEnrollmentID: UUID(), approvedWith: .device)
        var current = captured
        current.nodeEnrollmentID = UUID()
        store.save(current)
        let reenrolled = MacOpenClawIDDevice(
            hostname: captured.hostname, clawID: captured.clawID, discoveryOrigin: captured.discoveryOrigin,
            deviceEnrollmentID: UUID(), nodeEnrollmentID: UUID(), approvedWith: .recoveryKit)
        var deleted: MacOpenClawIDDevice?
        await store.remove(
            captured, origin: .elsewhere, stopRoute: {}, deselectNode: {},
            forgetKeys: { retired in
                store.save(reenrolled)
                await Task.yield()
                deleted = retired
            }, clearPrimary: {})
        #expect(deleted == current)
        #expect(deleted?.nodeEnrollmentID != captured.nodeEnrollmentID)
        #expect(store.load() == reenrolled)
        await store.remove(
            captured, origin: .elsewhere,
            stopRoute: { Issue.record("stale device removal stopped the new route") }, deselectNode: {},
            forgetKeys: { _ in Issue.record("stale device removal deleted new keys") }, clearPrimary: {})
        #expect(store.load() == reenrolled)
    }

    @Test func `verified removal during a local request retains local origin`() async throws {
        let suite = "ocid-local-removal-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = MacOpenClawIDDeviceStore(defaults: defaults, databaseURL: URL(fileURLWithPath: "/unused.sqlite"))
        let device = try MacOpenClawIDDevice(
            hostname: "studio.example.test",
            clawID: "fixture",
            discoveryOrigin: #require(URL(string: "https://id.example.test")),
            deviceEnrollmentID: UUID(),
            nodeEnrollmentID: nil,
            approvedWith: .device)
        store.save(device)
        store.beginLocalRemoval(device)
        await store.remove(
            device, origin: .elsewhere, stopRoute: {}, deselectNode: {}, forgetKeys: { _ in }, clearPrimary: {})
        store.endLocalRemoval(device)
        #expect(store.lastRemoval()?.origin == .here)
        store.clearRemoval()
        #expect(store.lastRemoval() == nil)
    }

    @Test func `missing local trust is not reported as verified removal`() async throws {
        let peer = try await OpenClawIDNodeIdentity.loadOrCreate(store: RemovalFixtureIdentity())
        await #expect(throws: OpenClawIDDeviceRouteError.trustUnavailable) {
            try await Self.refreshWithoutTrust(peer: peer)
        }
    }

    private nonisolated static func refreshWithoutTrust(peer: OpenClawIDNodeIdentity) async throws {
        _ = try await OpenClawIDDeviceRoute.refresh(
            hostname: "studio.example.test",
            discoveryOrigin: #require(URL(string: "https://id.example.test")),
            peer: peer,
            admission: .owner,
            node: nil,
            session: { nil },
            store: MissingRemovalTrust())
    }

    @Test func `settings offers enrollment without a remote primary and preserves migration`() {
        let removal = MacOpenClawIDRemoval(hostname: "studio.example.test", date: Self.now, origin: .here)
        for mode in [AppState.ConnectionMode.unconfigured, .local] {
            for note in [nil, removal] {
                #expect(OpenClawIDSettingsModel.unenrolledPresentation(
                    available: true, mode: mode, transport: .direct, target: "", url: "", removal: note) ==
                    .signIn(removal: note))
            }
        }
        #expect(OpenClawIDSettingsModel.unenrolledPresentation(
            available: false, mode: .unconfigured, transport: .direct, target: "", url: "", removal: removal) == nil)
        #expect(OpenClawIDSettingsModel.unenrolledPresentation(
            available: true, mode: .remote, transport: .direct, target: "", url: "wss://studio.ts.net", removal: nil) ==
            .migrate(claw: "studio.ts.net", route: "Tailscale", address: "studio.ts.net"))
    }

    @Test(arguments: [MacOpenClawIDRemoval.Origin.here, .elsewhere])
    func `dashboard recovery escapes names and offers enrollment not reload`(origin: MacOpenClawIDRemoval.Origin) {
        let removal = MacOpenClawIDRemoval(hostname: "studio<&>.example.test", date: Self.now, origin: origin)
        let html = DashboardFailurePage.html(removal: removal, now: Self.now.addingTimeInterval(120))
        #expect(html.contains("studio&lt;&amp;&gt;"))
        #expect(!html.contains("studio<&>"))
        #expect(html.contains("openclaw-id-sign-in"))
        #expect(html.contains("Set up a different connection"))
        #expect(html.contains("close-recovery"))
        #expect(!html.contains("type:'reload'"))
        #expect(!html.contains("class=\"badge\""))
        #expect(html.contains(origin == .here ? "You removed it in Settings 2m ago" : "removed from another device"))
        if origin == .here {
            #expect(removal.dashboardMessage(now: Self.now.addingTimeInterval(120)) ==
                "You removed it in Settings 2m ago. " +
                "Chat, the dashboard and tools on this Mac no longer reach studio<&>.example.test.")
        }
    }

    @Test func `removed menu offers sign in first without gateway not configured`() {
        let snapshot = StatusMenuDescriptor.Snapshot(
            connection: .unconfigured,
            removal: .init(hostname: "studio.example.test", date: Self.now, origin: .here),
            openClawIDAvailable: true)
        let entries = StatusMenuDescriptor.build(from: snapshot).sections.flatMap(\.entries)
        #expect(entries.prefix(2).map(\.id) == ["header", "action.openClawIDSignIn"])
        #expect(!entries.contains { $0.id == "placeholder" })
        #expect(snapshot.removal?.subtitle(now: Self.now.addingTimeInterval(120)) == "Removed from studio · 2m ago")
    }
}

private struct RemovalFixtureIdentity: OpenClawIDNodeIdentityStore {
    func loadOrCreateSeed() -> Data {
        Data(repeating: 7, count: 32)
    }
}

private struct MissingRemovalTrust: OpenClawIDNodeTrustStore {
    func load(hostname _: String) -> OpenClawIDNodeTrustState? {
        nil
    }

    func observe(hostname _: String, state _: OpenClawIDNodeTrustState) {
        Issue.record("Unexpected observation")
    }

    func prepareEnrollment(_: OpenClawIDEnrollmentTrustRequest) {
        Issue.record("Unexpected enrollment")
    }

    func commit(_: OpenClawIDNodeTrustTarget) {
        Issue.record("Unexpected commit")
    }
}

private actor AccessibleClaws: OpenClawIDNodeEnrollmentHTTP {
    private let status: Int
    private let address: (status: Int, body: String)
    private(set) var requests = 0

    init(status: Int, address: (status: Int, body: String)) {
        self.status = status
        self.address = address
    }

    func send(_ request: URLRequest) -> OpenClawIDNodeEnrollmentHTTPResponse {
        if request.url?.path == "/v2/hostnames/claw.example.test/protocol" {
            return .init(status: self.address.status, body: Data(self.address.body.utf8))
        }
        #expect(request.url?.path == "/v2/account/claws")
        self.requests += 1
        return .init(status: self.status, body: Data("[]".utf8))
    }
}
