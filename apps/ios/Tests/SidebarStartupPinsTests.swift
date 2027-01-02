import GRDB
import OpenClawKit
import os
import SwiftUI
import UIKit
import Vision
import XCTest
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
final class SidebarStartupPinsTests: XCTestCase {
    func testConfirmedRosterWritesOnlyChangedRowsAndKeepsScope() async throws {
        let databases = try self.makeRosterDatabases()
        let cache = databases.store(gatewayID: "gateway-a")
        let otherGateway = databases.store(gatewayID: "gateway-b")
        let first = OpenClawChatSessionEntry(key: "first", kind: "direct", updatedAt: 3, label: "First")
        let second = OpenClawChatSessionEntry(key: "second", kind: "direct", updatedAt: 2, label: "Second")
        let removed = OpenClawChatSessionEntry(key: "third", kind: "direct", updatedAt: 1, label: "Third")
        let updated = OpenClawChatSessionEntry(key: second.key, kind: "direct", updatedAt: 2, label: "Renamed")
        let peer = OpenClawChatSessionEntry(key: second.key, kind: "direct", updatedAt: 2, label: "Peer")
        let roster = OpenClawChatSQLiteTranscriptCache.SidebarRoster(
            profileID: "viewer", credentialBinding: "binding", pinKeys: [second.key])
        await cache.storeSidebarSessions([first, second, removed], agentID: "main", roster: roster)
        await cache.storeSidebarSessions([peer], agentID: "other", roster: roster)
        await otherGateway.storeSidebarSessions([peer], agentID: "main", roster: roster)
        try await databases.cacheQueue.write { db in
            try db.execute(sql: """
            CREATE TABLE roster_writes(operation TEXT NOT NULL, session_key TEXT NOT NULL);
            CREATE TRIGGER track_roster_inserts AFTER INSERT ON cached_agent_sessions
            BEGIN INSERT INTO roster_writes VALUES ('insert', NEW.session_key); END;
            CREATE TRIGGER track_roster_updates AFTER UPDATE ON cached_agent_sessions
            BEGIN INSERT INTO roster_writes VALUES ('update', NEW.session_key); END;
            CREATE TRIGGER track_roster_deletes AFTER DELETE ON cached_agent_sessions
            BEGIN INSERT INTO roster_writes VALUES ('delete', OLD.session_key); END;
            """)
        }

        await cache.storeSidebarSessions([first, updated, removed], agentID: "main", roster: roster)
        await cache.storeSidebarSessions([first, updated, removed], agentID: "main", roster: roster)
        let firstWrites = try await self.rosterWrites(databases)
        XCTAssertEqual(firstWrites, ["update:second"])

        await cache.storeSidebarSessions([updated, first], agentID: "main", roster: roster)
        let stored = await cache.loadSidebarSessions(agentID: "main", credentialBinding: "binding", profileID: "viewer")
        XCTAssertEqual(stored?.rows.map(\.key), [second.key, first.key])
        XCTAssertEqual(stored?.rows.map(\.label), ["Renamed", "First"])
        let writes = try await self.rosterWrites(databases)
        XCTAssertEqual(writes, ["update:second", "update:second", "update:first", "delete:third"])

        let wrongCredential = await cache.loadSidebarSessions(
            agentID: "main", credentialBinding: "other-binding", profileID: "viewer")
        let wrongProfile = await cache.loadSidebarSessions(
            agentID: "main", credentialBinding: "binding", profileID: "other-viewer")
        let scopedToOtherAgent = await cache.loadSidebarSessions(
            agentID: "other", credentialBinding: "binding", profileID: "viewer")
        let scopedToOtherGateway = await otherGateway.loadSidebarSessions(
            agentID: "main", credentialBinding: "binding", profileID: "viewer")
        XCTAssertNil(wrongCredential)
        XCTAssertNil(wrongProfile)
        XCTAssertEqual(scopedToOtherAgent?.rows.map(\.label), ["Peer"])
        XCTAssertEqual(scopedToOtherGateway?.rows.map(\.label), ["Peer"])
    }

    func testRosterWriteFailureRollsBackRowsAndConfirmation() async throws {
        let databases = try self.makeRosterDatabases()
        let cache = databases.store(gatewayID: "gateway")
        let keep = OpenClawChatSessionEntry(key: "keep", kind: "direct", label: "Original")
        let remove = OpenClawChatSessionEntry(key: "remove", kind: "direct", label: "Removal rejected")
        let changed = OpenClawChatSessionEntry(key: keep.key, kind: "direct", label: "Changed")
        let roster = OpenClawChatSQLiteTranscriptCache.SidebarRoster(
            profileID: "viewer", credentialBinding: "binding", pinKeys: [keep.key])
        await cache.storeSidebarSessions([keep, remove], agentID: "main", roster: roster)
        try await databases.cacheQueue.write { db in
            try db.execute(sql: """
            CREATE TRIGGER reject_roster_removal BEFORE DELETE ON cached_agent_sessions
            WHEN OLD.session_key = 'remove'
            BEGIN SELECT RAISE(ABORT, 'test prevents row removal'); END;
            """)
        }
        let attemptedRoster = OpenClawChatSQLiteTranscriptCache.SidebarRoster(
            profileID: "replacement", credentialBinding: "new-binding", pinKeys: [])
        await cache.storeSidebarSessions([changed], agentID: "main", roster: attemptedRoster)
        let original = await cache.loadSidebarSessions(
            agentID: "main", credentialBinding: "binding", profileID: "viewer")
        let attempted = await cache.loadSidebarSessions(
            agentID: "main", credentialBinding: "new-binding", profileID: "replacement")
        XCTAssertEqual(original?.rows.map(\.key), [keep.key, remove.key])
        XCTAssertEqual(original?.rows.map(\.label), ["Original", "Removal rejected"])
        XCTAssertEqual(original?.roster.pinKeys, [keep.key])
        XCTAssertNil(attempted)
    }

    private func makeRosterDatabases() throws -> OpenClawClientDatabases {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        self.addTeardownBlock {
            try databases.close()
            try FileManager.default.removeItem(at: directory)
        }
        return databases
    }

    private func rosterWrites(_ databases: OpenClawClientDatabases) async throws -> [String] {
        try await databases.cacheQueue.read { db in
            try String.fetchAll(db, sql: "SELECT operation || ':' || session_key FROM roster_writes ORDER BY rowid")
        }
    }

    func testColdLaunchShowsOlderPersonalPinsBeforeGatewayResponds() async {
        let gateway = UUID().uuidString
        let rows = (0..<54).map { index in
            OpenClawChatSessionEntry(key: "agent:main:s\(index)", kind: "direct", updatedAt: Double(index))
        }
        let order = [rows[1].key, rows[0].key]
        let pins = IOSSidebarPins(entries: order.map { "session:\($0)" })
        let warm = NodeAppModel()
        warm.connectedGatewayID = gateway
        warm.gatewayDefaultAgentId = "main"
        // A shared-token setup link can suppress device-token login even though the Gateway paired this device.
        let instanceID = GatewaySettingsStore.currentInstanceID()
        XCTAssertTrue(GatewaySettingsStore.saveGatewayCredentials(
            token: UUID().uuidString,
            bootstrapToken: nil,
            password: nil,
            gatewayStableID: gateway,
            suppressStoredDeviceAuth: true,
            instanceId: instanceID))
        defer { GatewaySettingsStore.deleteGatewayCredentials(instanceId: instanceID, stableID: gateway) }
        let device = DeviceIdentityStore.loadOrCreate()
        DeviceAuthStore.storeToken(
            deviceId: device.deviceId,
            role: "operator",
            token: UUID().uuidString,
            gatewayID: gateway)
        defer { DeviceAuthStore.clearToken(deviceId: device.deviceId, role: "operator", gatewayID: gateway) }
        warm.apply(.connected(.init(profileID: "viewer")), to: .operator, route: nil)
        let first = RootSidebarModel()
        first.testRosterLoad = {
            await warm.storeCachedChatSessions(rows, gatewayID: gateway, agentID: "main")
            return .init(sessions: rows, isCached: false)
        }
        await first.refresh(appModel: warm) { _ in pins }

        let cold = NodeAppModel()
        cold.connectedGatewayID = gateway
        cold.gatewayDefaultAgentId = "main"
        cold.apply(.attemptStarted, to: .operator, route: nil)
        let drawer = RootSidebarModel()
        await drawer.refresh(appModel: cold)
        XCTAssertFalse(drawer.isPreparingDrawerSessions(appModel: cold))
        XCTAssertEqual(cold.displayedSidebarPins?.positions.sorted { $0.value < $1.value }.map(\.key), order)
        XCTAssertEqual(Set(drawer.sessions.map(\.key)), Set((Array(rows.suffix(50)) + [rows[0], rows[1]]).map(\.key)))
        XCTAssertFalse(drawer.isSessionRosterComplete, "A restored subset is not a full Gateway roster")
        cold.apply(.connected(.init(profileID: "viewer")), to: .operator, route: nil)
        let retained = drawer.sessions.map(\.key)
        let newOrder = [rows[2].key] + order + [rows[3].key]
        let updatedPins = IOSSidebarPins(entries: newOrder.map { "session:\($0)" })
        drawer.testRosterLoad = { .init(sessions: [rows[2]], isCached: false, isComplete: false) }
        await drawer.refresh(appModel: cold) { _ in updatedPins }
        XCTAssertEqual(drawer.sessions.map(\.key), retained + [rows[2].key])
        let saved = await cold.loadConfirmedSidebar()
        XCTAssertEqual(saved?.pins.orderedKeys, newOrder)
        XCTAssertEqual(saved?.snapshot.sessions.map(\.key), retained + [rows[2].key])

        drawer.testRosterLoad = { .init(sessions: [rows[2], rows[3]], isCached: false, isComplete: false) }
        await drawer.refreshSessions(appModel: cold)
        let repaired = await cold.loadConfirmedSidebar()
        XCTAssertEqual(repaired?.snapshot.sessions.map(\.key), retained + [rows[2].key, rows[3].key])
        XCTAssertTrue(GatewaySettingsStore.saveGatewayCredentials(
            token: UUID().uuidString,
            bootstrapToken: nil,
            password: nil,
            gatewayStableID: gateway,
            suppressStoredDeviceAuth: true,
            instanceId: instanceID))
        let differentCredential = NodeAppModel()
        differentCredential.connectedGatewayID = gateway
        differentCredential.gatewayDefaultAgentId = "main"
        differentCredential.apply(.attemptStarted, to: .operator, route: nil)
        let empty = RootSidebarModel()
        await empty.refresh(appModel: differentCredential)
        XCTAssertTrue(empty.isPreparingDrawerSessions(appModel: differentCredential))
        XCTAssertEqual(differentCredential.displayedSidebarPins, IOSSidebarPins())
        cold.apply(.connected(.init(profileID: "different-account")), to: .operator, route: nil)
        XCTAssertTrue(drawer.isPreparingDrawerSessions(appModel: cold))
        XCTAssertEqual(cold.displayedSidebarPins, IOSSidebarPins())
    }

    func testColdLaunchRefreshIndicatorWaitsHalfASecondAndStopsOnResponse() async throws {
        let gateway = UUID().uuidString
        let app = NodeAppModel()
        app.connectedGatewayID = gateway
        app.gatewayDefaultAgentId = "main"
        let device = DeviceIdentityStore.loadOrCreate()
        DeviceAuthStore.storeToken(
            deviceId: device.deviceId,
            role: "operator",
            token: UUID().uuidString,
            gatewayID: gateway)
        defer { DeviceAuthStore.clearToken(deviceId: device.deviceId, role: "operator", gatewayID: gateway) }
        let binding = try XCTUnwrap(app.sidebarCredentialBinding)
        await app.prepareClientDatabases()
        let cache = try XCTUnwrap(app.makeChatOfflineStore())
        let pin = OpenClawChatSessionEntry(key: "agent:main:atlas", kind: "direct", label: "Atlas")
        let account = GatewaySessionInfo(profileID: "viewer")
        let model = RootSidebarModel()
        app.apply(.attemptStarted, to: .operator, route: nil)
        XCTAssertNil(model.pendingRosterOwner(appModel: app), "An empty sidebar has no refresh indicator")
        await cache.storeSidebarSessions(
            [pin],
            agentID: "main",
            roster: .init(profileID: "viewer", credentialBinding: binding, pinKeys: [pin.key]))
        await model.refresh(appModel: app)
        XCTAssertEqual(model.sessions.map(\.key), [pin.key])
        let owner = try XCTUnwrap(model.pendingRosterOwner(appModel: app), "Waiting on the first connection")

        let clockStarted = expectation(description: "Waiting for the indicator deadline")
        let (ticks, clock) = AsyncStream<Void>.makeStream()
        defer { clock.finish() }
        model.sessionRefreshSleep = { delay in
            XCTAssertEqual(delay, .milliseconds(500))
            var iterator = ticks.makeAsyncIterator()
            clockStarted.fulfill()
            _ = await iterator.next()
        }
        let indicator = Task { await model.delayRefreshIndicator(for: owner) }
        let started = await XCTWaiter.fulfillment(of: [clockStarted], timeout: 2)
        guard started == .completed else { return XCTFail("The delay never started") }
        XCTAssertFalse(model.showsRefreshIndicator(for: model.pendingRosterOwner(appModel: app)))
        clock.yield(())
        await indicator.value
        XCTAssertTrue(model.showsRefreshIndicator(for: model.pendingRosterOwner(appModel: app)))

        app.apply(.connected(account), to: .operator, route: nil)
        XCTAssertEqual(model.pendingRosterOwner(appModel: app), owner, "Do not restart the delay at handshake")
        XCTAssertTrue(model.showsRefreshIndicator(for: model.pendingRosterOwner(appModel: app)))
        model.testRosterLoad = { .init(sessions: [pin], isCached: false) }
        await model.refresh(appModel: app) { _ in nil }
        XCTAssertNil(model.pendingRosterOwner(appModel: app))
        XCTAssertFalse(model.showsRefreshIndicator(for: model.pendingRosterOwner(appModel: app)))
    }

    func testGenericRosterWritesOnlyUntilSidebarRosterIsConfirmed() async throws {
        let model = NodeAppModel()
        model.connectedGatewayID = UUID().uuidString
        model.gatewayDefaultAgentId = "main"
        await model.prepareClientDatabases()
        let cache = try XCTUnwrap(model.makeChatOfflineStore())
        let rows = (0..<2000).map { index in
            OpenClawChatSessionEntry(key: "agent:main:session-\(index)", kind: "direct", updatedAt: Double(index))
        }
        await cache.storeSessions(rows, agentID: "main")
        let unconfirmed = await cache.loadSessions(agentID: "main")
        let expected = rows.suffix(OpenClawChatSQLiteTranscriptCache.maxCachedSessions).reversed()
        XCTAssertEqual(unconfirmed.map(\.key), expected.map(\.key))

        let pin = rows[0]
        let roster = OpenClawChatSQLiteTranscriptCache.SidebarRoster(
            profileID: "viewer", credentialBinding: "test-binding", pinKeys: [pin.key])
        await cache.storeSidebarSessions([pin], agentID: "main", roster: roster)
        await cache.storeSessions(rows, agentID: "main")
        let retained = await cache.loadSidebarSessions(
            agentID: "main", credentialBinding: roster.credentialBinding, profileID: roster.profileID)
        XCTAssertEqual(retained?.rows.map(\.key), [pin.key])
        XCTAssertEqual(retained?.roster.pinKeys, [pin.key])
    }

    func testConnectedGatewaySwitchRestoresConfirmedRowsUntilLiveReplacement() async {
        let atlas = UUID().uuidString
        let birch = UUID().uuidString
        let app = NodeAppModel()
        let device = DeviceIdentityStore.loadOrCreate()
        for gateway in [atlas, birch] {
            DeviceAuthStore.storeToken(
                deviceId: device.deviceId,
                role: "operator",
                token: UUID().uuidString,
                gatewayID: gateway)
        }
        defer {
            for gateway in [atlas, birch] {
                DeviceAuthStore.clearToken(deviceId: device.deviceId, role: "operator", gatewayID: gateway)
            }
        }
        app.connectedGatewayID = atlas
        app.gatewayDefaultAgentId = "main"
        app.apply(.connected(.init(profileID: "viewer")), to: .operator, route: nil)
        let drawer = RootSidebarModel()
        let old = OpenClawChatSessionEntry(key: "agent:main:notes", kind: "direct", label: "Atlas notes")
        drawer.testRosterLoad = { .init(sessions: [old], isCached: false) }
        await drawer.refresh(appModel: app) { _ in IOSSidebarPins() }
        app.connectedGatewayID = birch
        let other = OpenClawChatSessionEntry(key: old.key, kind: "direct", label: "Birch notes")
        drawer.testRosterLoad = {
            XCTAssertTrue(drawer.isPreparingDrawerSessions(appModel: app))
            XCTAssertTrue(drawer.sessions.isEmpty)
            return .init(sessions: [other], isCached: false)
        }
        await drawer.refresh(appModel: app) { _ in IOSSidebarPins() }
        app.connectedGatewayID = atlas
        let updated = OpenClawChatSessionEntry(key: old.key, kind: "direct", label: "Atlas revised notes")
        drawer.testRosterLoad = {
            XCTAssertFalse(drawer.isPreparingDrawerSessions(appModel: app))
            XCTAssertEqual(drawer.sessions.map(\.label), [old.label])
            return .init(sessions: [updated], isCached: false)
        }
        await drawer.refresh(appModel: app) { _ in IOSSidebarPins() }
        XCTAssertEqual(drawer.sessions.map(\.key), [updated.key])
        XCTAssertEqual(drawer.sessions.map(\.label), [updated.label])
    }

    func testAgentSwitchRestoresCachedPinsOfflineAndShowsPartialResultsOnline() async throws {
        let gateway = UUID().uuidString
        let model = NodeAppModel()
        model.connectedGatewayID = gateway
        model.gatewayDefaultAgentId = "main"
        let device = DeviceIdentityStore.loadOrCreate()
        DeviceAuthStore.storeToken(
            deviceId: device.deviceId,
            role: "operator",
            token: UUID().uuidString,
            gatewayID: gateway)
        defer { DeviceAuthStore.clearToken(deviceId: device.deviceId, role: "operator", gatewayID: gateway) }
        let account = GatewaySessionInfo(profileID: "viewer")
        model.apply(.connected(account), to: .operator, route: nil)
        let recent = OpenClawChatSessionEntry(key: "agent:main:recent", kind: "direct", updatedAt: 2)
        let pin = OpenClawChatSessionEntry(key: "agent:main:pin", kind: "direct", updatedAt: 1)
        let drawer = RootSidebarModel()
        drawer.testRosterLoad = {
            await model.storeCachedChatSessions([recent, pin], gatewayID: gateway, agentID: "main")
            return .init(sessions: [recent, pin], isCached: false)
        }
        await drawer.refresh(appModel: model) { _ in IOSSidebarPins(entries: ["session:\(pin.key)"]) }
        await model.prepareClientDatabases()
        let cache = try XCTUnwrap(model.makeChatOfflineStore())
        // This is the same cache operation the chat's bounded sessions.list response calls.
        await cache.storeSessions([recent], agentID: "main")

        model.setSelectedAgentId("other")
        let other = OpenClawChatSessionEntry(key: "agent:other:notes", kind: "direct")
        drawer.testRosterLoad = { .init(sessions: [other], isCached: false) }
        await drawer.refresh(appModel: model) { _ in IOSSidebarPins() }
        model.apply(.dropped, to: .operator, route: nil)
        model.setSelectedAgentId("main")
        drawer.testRosterLoad = nil
        await drawer.refresh(appModel: model)
        XCTAssertEqual(drawer.sessions.map(\.key), [recent.key, pin.key])
        XCTAssertEqual(model.displayedSidebarPins?.orderedKeys, [pin.key])

        model.apply(.connected(account), to: .operator, route: nil)
        model.setSelectedAgentId("other")
        let fresh = OpenClawChatSessionEntry(key: "agent:other:new", kind: "direct")
        drawer.testRosterLoad = { .init(sessions: [fresh], isCached: false, isComplete: false) }
        await drawer.refresh(appModel: model)
        XCTAssertEqual(drawer.sessions.map(\.key), [fresh.key])
        XCTAssertNotNil(drawer.sessionErrorText)
    }

    func testColdLaunchKeepsConfirmedPinChangesWithoutRosterRefresh() async throws {
        let gateway = UUID().uuidString
        let app = NodeAppModel(audioAdmissionInitiallyAllowed: false)
        app.connectedGatewayID = gateway
        app.gatewayDefaultAgentId = "main"
        let device = DeviceIdentityStore.loadOrCreate()
        DeviceAuthStore.storeToken(
            deviceId: device.deviceId, role: "operator", token: UUID().uuidString, gatewayID: gateway)
        defer { DeviceAuthStore.clearToken(deviceId: device.deviceId, role: "operator", gatewayID: gateway) }
        let account = GatewaySessionInfo(profileID: "viewer")
        app.apply(.connected(account), to: .operator, route: nil)
        let rows = (0..<53).map { index in
            var row = OpenClawChatSessionEntry(key: "agent:main:c\(index)", kind: "direct", updatedAt: Double(index))
            if index == 1 {
                row.sessionId = "pinned"
                row.lifecycleRevision = "original"
            }
            return row
        }
        let old = rows[0].key
        let added = rows[1].key
        let drawer = RootSidebarModel()
        drawer.testRosterLoad = { .init(sessions: rows, isCached: false) }
        await drawer.refresh(appModel: app) { _ in IOSSidebarPins(entries: ["session:\(old)"]) }

        let server = try await NativeGatewayWebSocketFixture.start(issuedDeviceTokens: [])
        defer { server.stop() }
        server.acceptedOperatorScopes = []
        server.requestHandler = { _, method, _ in
            switch method {
            case "users.prefs.get": ["status": "ok", "entries": ["ui.railShortcuts": ["session:\(old)"]]]
            case "users.prefs.set": ["status": "ok"]
            default: nil
            }
        }
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.deviceAuthGatewayID = gateway
        try await app.operatorSession.connect(
            url: server.url(),
            credentials: .init(),
            connectOptions: options,
            sessionBox: nil,
            onConnected: {},
            onDisconnected: { _ in },
            onInvoke: { .init(
                id: $0.id,
                ok: false) })

        func checkRelaunch(pins: [String], file: StaticString = #filePath, line: UInt = #line) async {
            let cold = NodeAppModel(audioAdmissionInitiallyAllowed: false)
            cold.connectedGatewayID = gateway
            cold.gatewayDefaultAgentId = "main"
            cold.apply(.attemptStarted, to: .operator, route: nil)
            let restored = RootSidebarModel()
            await restored.refresh(appModel: cold)
            XCTAssertEqual(cold.displayedSidebarPins?.orderedKeys, pins, file: file, line: line)
            XCTAssertEqual(
                Set(restored.sessions.map(\.key)),
                Set(rows.suffix(50).map(\.key) + pins),
                file: file,
                line: line)
        }

        let prefsRead = AsyncTestGate()
        drawer.testRosterLoad = {
            await prefsRead.wait()
            try await app.setPersonalSidebarPin(old, pinned: false)
            await checkRelaunch(pins: [])
            return .init(sessions: rows, isCached: false)
        }
        await drawer.refresh(appModel: app) { model in
            let prior = await model.readPersonalSidebarPins()
            XCTAssertEqual(prior?.orderedKeys, [old])
            prefsRead.open()
            return prior
        }
        XCTAssertEqual(
            app.displayedSidebarPins?.orderedKeys,
            [],
            "The held roster must preserve the acknowledged unpin")
        await checkRelaunch(pins: [])
        server.requestHandler = { _, method, _ in
            guard method == "users.prefs.get" else { return nil }
            return ["status": "ok", "entries": ["ui.railShortcuts": ["session:\(added)"]]]
        }
        await app.refreshPersonalSidebarPins()
        await checkRelaunch(pins: [added])
        let cache = try XCTUnwrap(app.makeChatOfflineStore())
        let owner = try XCTUnwrap(app.sidebarOwner)
        func history(_ text: String) throws -> OpenClawChatHistoryPayload {
            try JSONDecoder().decode(OpenClawChatHistoryPayload.self, from: Data(#"""
            {"sessionKey":"agent:main:c1","sessionId":"pinned","messages":[{"role":"assistant","content":"\#(text)"}]}
            """#.utf8))
        }
        func savedText() async throws -> String? {
            let offline = await app.confirmedRecentPage(for: added, ownerID: app.chatViewModelOwnerID)
            let preview = try await cache.recentSelection(XCTUnwrap(offline))
            return preview.first?.content.first?.text
        }
        let previous = try XCTUnwrap(drawer.recentPage(for: added, app: app))
        try await cache.saveRecentPage(previous, history: history("Original"))
        var updated = rows
        updated[1].lastActivityAt = 2
        drawer.applyRoster(.init(sessions: updated, isCached: false), activeAgentID: owner.agentID)
        let pages = try await drawer.pendingRecentPages(
            .init(owner: owner, authority: app.operatorAuthorityGeneration, chat: "agent:main:main"),
            app: app,
            store: cache)
        let page = try XCTUnwrap(pages.first { $0.key == added })
        let interrupted = try await savedText()
        XCTAssertEqual(interrupted, "Original")
        try await cache.saveRecentPage(page, history: history("Updated"))
        let refreshed = try await savedText()
        XCTAssertEqual(refreshed, "Updated")
        drawer.testRosterLoad = { .init(sessions: [], isCached: false, isComplete: false) }
        await drawer.refresh(appModel: app) { _ in IOSSidebarPins() }
        await checkRelaunch(pins: [])
        XCTAssertTrue(drawer.isSessionRosterComplete)

        await app.prepareClientDatabases()
        let store = try XCTUnwrap(app.makeChatOfflineStore())
        // Delete this gateway's saved roster as soon as the pin update's first transaction commits.
        try await store.databases.cacheQueue.writeWithoutTransaction { db in
            db.afterNextTransaction { db in
                do {
                    try db.execute(sql: "DELETE FROM cached_session_rosters WHERE gateway_id = ?", arguments: [gateway])
                    XCTAssertEqual(db.changesCount, 1, "The interleaved clear must delete the seeded roster")
                } catch {
                    XCTFail("Could not delete the cached roster: \(error)")
                }
            }
        }
        await app.refreshPersonalSidebarPins()
        let cleared = await app.loadConfirmedSidebar()
        XCTAssertNil(cleared?.pins.orderedKeys, "A pin update must not restore a cleared sidebar")
        await app.operatorSession.disconnect()
    }

    func testColdLaunchRetriesSidebarWhenGatewayAccessConfigArrives() async throws {
        let isolation = await GatewayRegistryTestIsolation()
        defer { isolation.restore() }
        let state = try TemporaryOpenClawState(instanceID: UUID().uuidString)
        defer { state.restore() }
        let gateway = UUID().uuidString
        let application = try CloudflareAccessTestTokens.application()
        let principal = try CloudflareAccessPrincipal.verified(
            from: CloudflareAccessTestTokens().session(application: application))
        let origin = application.origin
        let url = try XCTUnwrap(URL(string: "wss://gateway.example.test:8443"))
        XCTAssertTrue(GatewaySettingsStore.upsertGatewayRegistryEntry(
            .init(
                stableID: gateway,
                kind: .manual,
                name: "Access test",
                host: url.host,
                port: url.port,
                useTLS: true,
                accessOrigin: origin,
                lastConnectedAtMs: nil),
            activate: true))
        let device = DeviceIdentityStore.loadOrCreate()
        let token = UUID().uuidString
        DeviceAuthStore.storeToken(deviceId: device.deviceId, role: "operator", token: token, gatewayID: gateway)
        defer { DeviceAuthStore.clearToken(deviceId: device.deviceId, role: "operator", gatewayID: gateway) }
        XCTAssertTrue(GatewayAccessDeviceAuthBindingStore.shared.bind(
            token,
            principal: principal,
            deviceID: device.deviceId,
            gatewayID: gateway,
            role: "operator",
            profile: .primary))
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.deviceAuthGatewayID = gateway
        let ingressIsCurrent = OSAllocatedUnfairLock(initialState: true)
        let config = GatewayConnectConfig(
            url: url,
            stableID: gateway,
            token: nil,
            bootstrapToken: nil,
            password: nil,
            nodeOptions: options,
            ingressAuthorization: GatewayIngressAuthorization(
                origin: origin,
                principal: principal,
                revision: 1,
                registrationID: UUID(),
                headers: { _ in [:] },
                isCurrent: { ingressIsCurrent.withLock { $0 } },
                dashboardCookie: { _ in nil },
                checkResponse: { _ in },
                load: { request, operation in try await operation(request) }))
        let warm = NodeAppModel(audioAdmissionInitiallyAllowed: false)
        warm.activeGatewayConnectConfig = config
        warm.selectedAgentId = "main"
        let binding = try XCTUnwrap(warm.sidebarCredentialBinding)
        let drawing = NodeAppModel(audioAdmissionInitiallyAllowed: false)
        drawing.activeGatewayConnectConfig = config
        drawing.apply(.connected(.init(profileID: "viewer")), to: .operator, route: nil)
        XCTAssertEqual(drawing.mediaCredentialBinding(for: gateway), binding)
        ingressIsCurrent.withLock { $0 = false }
        XCTAssertNil(warm.sidebarCredentialBinding, "An expired ingress cannot select the saved sidebar")
        XCTAssertNil(drawing.mediaCredentialBinding(for: gateway), "An expired ingress cannot select saved photos")
        ingressIsCurrent.withLock { $0 = true }
        await warm.prepareClientDatabases()
        let store = try XCTUnwrap(warm.makeChatOfflineStore())
        let pin = OpenClawChatSessionEntry(key: "agent:main:atlas", kind: "direct", label: "Atlas")
        await store.storeSidebarSessions(
            [pin], agentID: "main", roster: .init(profileID: "viewer", credentialBinding: binding, pinKeys: [pin.key]))

        let cold = NodeAppModel(audioAdmissionInitiallyAllowed: false)
        cold.connectedGatewayID = gateway
        cold.selectedAgentId = "main"
        cold.apply(.attemptStarted, to: .operator, route: nil)
        let drawer = RootSidebarModel()
        let identity = cold.chatViewModelIdentityID
        XCTAssertNil(cold.sidebarCredentialBinding)
        await drawer.refresh(appModel: cold)
        XCTAssertNil(cold.cachedSidebarOwner, "The Access principal is not available yet")

        cold.activeGatewayConnectConfig = config
        XCTAssertEqual(cold.chatViewModelIdentityID, identity, "The saved Gateway and selected agent did not change")
        XCTAssertEqual(cold.sidebarCredentialBinding, binding)
        await drawer.refresh(appModel: cold)
        XCTAssertFalse(cold.isOperatorGatewayConnected)
        XCTAssertEqual(cold.cachedSidebarOwner?.profileID, "viewer")
        XCTAssertEqual(cold.displayedSidebarPins?.orderedKeys, [pin.key])
        XCTAssertEqual(drawer.sessions.map(\.key), [pin.key])
        cold.chatPresentation.sync(appModel: cold)
        let chat = try XCTUnwrap(cold.chatPresentation.viewModel)
        defer { chat.detachTransport() }
        XCTAssertEqual(chat.transcriptViewerProfileID, "viewer", "Saved messages keep their side while offline")
    }

    func testPhotoKeyIsReadOncePerConnectionAndFollowsTheSignIn() throws {
        let gateway = UUID().uuidString
        let app = NodeAppModel(audioAdmissionInitiallyAllowed: false)
        app.connectedGatewayID = gateway
        let device = DeviceIdentityStore.loadOrCreate()
        func signIn() {
            DeviceAuthStore.storeToken(
                deviceId: device.deviceId, role: "operator", token: UUID().uuidString, gatewayID: gateway)
        }
        defer { DeviceAuthStore.clearToken(deviceId: device.deviceId, role: "operator", gatewayID: gateway) }
        XCTAssertNil(app.mediaCredentialBinding(for: gateway))
        signIn()
        let waiting = try XCTUnwrap(app.mediaCredentialBinding(for: gateway))
        DeviceAuthStore.clearToken(deviceId: device.deviceId, role: "operator", gatewayID: gateway)
        XCTAssertNil(app.mediaCredentialBinding(for: gateway), "A sign-in rejected while connecting hides saved photos")

        signIn()
        app.apply(.connected(.init(profileID: "viewer")), to: .operator, route: nil)
        let first = try XCTUnwrap(app.mediaCredentialBinding(for: gateway))
        XCTAssertEqual(first, app.sidebarCredentialBinding)
        XCTAssertNotEqual(first, waiting)
        signIn()
        XCTAssertEqual(app.mediaCredentialBinding(for: gateway), first, "Drawing a photo does not read the sign-in")
        let second = try XCTUnwrap(app.mediaCredentialBinding(for: gateway, fresh: true))
        XCTAssertEqual(second, app.sidebarCredentialBinding)
        XCTAssertNotEqual(second, first)
        XCTAssertEqual(app.mediaCredentialBinding(for: gateway), second)
        XCTAssertNil(app.mediaCredentialBinding(for: UUID().uuidString), "Another Gateway has its own key")
        XCTAssertEqual(app.mediaCredentialBinding(for: gateway), second)

        let instanceID = GatewaySettingsStore.loadStableInstanceID() ?? UUID().uuidString
        GatewaySettingsStore.saveStableInstanceID(instanceID)
        defer { GatewaySettingsStore.deleteGatewayCredentials(instanceId: instanceID, stableID: gateway) }
        XCTAssertTrue(GatewaySettingsStore.saveGatewayCredentials(
            token: nil,
            bootstrapToken: nil,
            password: "edited",
            gatewayStableID: gateway,
            suppressStoredDeviceAuth: false,
            instanceId: instanceID))
        XCTAssertNotEqual(app.mediaCredentialBinding(for: gateway), second, "A changed password changes the key")
        XCTAssertEqual(app.mediaCredentialBinding(for: gateway), app.sidebarCredentialBinding)

        app.apply(.dropped, to: .operator, route: nil)
        DeviceAuthStore.clearToken(deviceId: device.deviceId, role: "operator", gatewayID: gateway)
        XCTAssertNil(
            app.mediaCredentialBinding(for: gateway),
            "A sign-in rejected while reconnecting hides saved photos")
    }

    func testDrawerShowsOpenClawBrandBeforeFirstRoster() throws {
        let app = NodeAppModel()
        app.connectedGatewayID = UUID().uuidString
        let sidebar = RootSidebar(
            model: RootSidebarModel(),
            selectedDestination: .chat,
            isSidebarVisible: true,
            selectDestination: { _ in },
            selectSession: { _ in },
            openPagesEditor: {},
            openSearch: {})
            .environment(app)
            .environment(GatewayConnectionController(appModel: app, startDiscovery: false))
        let host = UIHostingController(rootView: sidebar)
        let bounds = CGRect(x: 0, y: 0, width: 340, height: 850)
        let window = UIWindow(frame: bounds)
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        host.view.layoutIfNeeded()
        let image = UIGraphicsImageRenderer(size: bounds.size).image { _ in
            host.view.drawHierarchy(in: bounds, afterScreenUpdates: true)
        }
        let words = try Self.words(in: Self.labels(in: image))
        XCTAssertTrue(words.contains("Sessions"), "The drawer must be visible")
        XCTAssertTrue(words.contains("OpenClaw"), "Before the first roster, the drawer shows the product brand")
        XCTAssertFalse(words.contains("Agent"))
    }

    func testDrawerDoesNotExposePartialPinsWhileReconnecting() async throws {
        for scheme: ColorScheme in [.light, .dark] {
            try await self.exerciseDrawer(scheme: scheme)
        }
    }

    func testReconnectKeepsLoadedPinsAndSessionsUntilRefresh() async {
        let app = NodeAppModel()
        app.connectedGatewayID = "sidebar-test-gateway"
        app.gatewayDefaultAgentId = "main"
        let account = GatewaySessionInfo(profileID: "sidebar-viewer")
        app.apply(.connected(account), to: .operator, route: nil)
        let model = RootSidebarModel()
        let row = OpenClawChatSessionEntry(key: "agent:main:atlas", kind: "direct", label: "Atlas")
        let pins = IOSSidebarPins(entries: ["session:\(row.key)"])
        app.personalSidebarPins = pins
        model.testRosterLoad = { .init(sessions: [row], isCached: false) }
        await model.refresh(appModel: app)
        XCTAssertFalse(model.isPreparingDrawerSessions(appModel: app))

        app.apply(.dropped, to: .operator, route: nil)
        app.prepareForGatewayConnect(
            stableID: "sidebar-test-gateway",
            connection: GatewayConnection(operator: .connecting(reconnect: true)),
            preservingFocusedChatSession: true)
        XCTAssertNil(app.chatDeliveryAgentId, "A displayed list cannot supply the agent for a send")
        XCTAssertEqual(app.sidebarOwner?.agentID, "main")
        XCTAssertFalse(model.isPreparingDrawerSessions(appModel: app))
        XCTAssertEqual(app.displayedSidebarPins, pins)
        model.testRosterLoad = { .init(sessions: [], isCached: true, isComplete: false) }
        await model.refresh(appModel: app)
        XCTAssertEqual(model.sessions.map(\.key), [row.key], "An offline subset cannot replace the live roster")
        XCTAssertEqual(app.displayedSidebarPins, pins)
        app.gatewayDefaultAgentId = "main"
        app.apply(.connected(account), to: .operator, route: nil)
        XCTAssertFalse(
            model.isPreparingDrawerSessions(appModel: app),
            "Refreshing must not replace ready rows with a skeleton")
        XCTAssertEqual(app.displayedSidebarPins, pins)

        let fresh = OpenClawChatSessionEntry(key: "agent:main:travel", kind: "direct", label: "Travel")
        let partial = ChatSessionRosterSnapshot(sessions: [fresh], isCached: false, isComplete: false)
        model.testRosterLoad = { partial }
        await model.refreshSessions(appModel: app)
        XCTAssertEqual(model.sessions.map(\.key), [row.key], "A partial event refresh cannot displace a confirmed pin")
        XCTAssertNil(model.sessionErrorText, "A partial refresh keeps the confirmed rows without an alert")

        let changedPins = IOSSidebarPins(entries: ["session:\(fresh.key)"])
        await model.refresh(appModel: app) { _ in changedPins }
        XCTAssertEqual(model.sessions.map(\.key), [row.key, fresh.key], "Keep the confirmed row and add the new pin")
        XCTAssertEqual(app.displayedSidebarPins, changedPins, "Apply the confirmed unpin even when page two fails")

        model.testRosterLoad = { .init(sessions: [fresh, row], isCached: false) }
        await model.refresh(appModel: app)
        XCTAssertEqual(model.sessions.map(\.key), [fresh.key, row.key])

        app.gatewayDefaultAgentId = "other-agent"
        XCTAssertTrue(model.isPreparingDrawerSessions(appModel: app))
        XCTAssertEqual(app.displayedSidebarPins, IOSSidebarPins())
        app.gatewayDefaultAgentId = "main"
        app.connectedGatewayID = "another-gateway"
        XCTAssertTrue(model.isPreparingDrawerSessions(appModel: app))
        app.connectedGatewayID = "sidebar-test-gateway"
        app.apply(.connected(GatewaySessionInfo(profileID: "another-viewer")), to: .operator, route: nil)
        XCTAssertTrue(model.isPreparingDrawerSessions(appModel: app))
        XCTAssertEqual(app.displayedSidebarPins, IOSSidebarPins())
    }

    func testRetainedRosterRefreshIndicatorWaitsHalfASecondAndStopsOnResponse() async throws {
        let app = NodeAppModel()
        app.connectedGatewayID = "sidebar-test-gateway"
        app.gatewayDefaultAgentId = "main"
        let account = GatewaySessionInfo(profileID: "sidebar-viewer")
        app.apply(.connected(account), to: .operator, route: nil)
        let model = RootSidebarModel()
        let atlas = OpenClawChatSessionEntry(key: "agent:main:atlas", kind: "direct", label: "Atlas")
        model.testRosterLoad = { .init(sessions: [atlas], isCached: false, isComplete: false) }
        await model.refresh(appModel: app)
        model.testRosterLoad = { .init(sessions: [atlas], isCached: false) }
        await model.refreshSessions(appModel: app) // A successful retry confirms the retained list.
        XCTAssertNil(model.pendingRosterOwner(appModel: app))

        app.apply(.dropped, to: .operator, route: nil)
        let owner = try XCTUnwrap(model.pendingRosterOwner(appModel: app))
        let clockStarted = expectation(description: "Waiting for the indicator deadline")
        var deadline: CheckedContinuation<Void, Never>?
        model.sessionRefreshSleep = { delay in
            XCTAssertEqual(delay, .milliseconds(500))
            await withCheckedContinuation { continuation in
                deadline = continuation
                clockStarted.fulfill()
            }
        }
        let indicator = Task { await model.delayRefreshIndicator(for: owner) }
        let started = await XCTWaiter.fulfillment(of: [clockStarted], timeout: 2)
        guard started == .completed else { return XCTFail("The delay never started") }
        XCTAssertFalse(model.showsRefreshIndicator(for: model.pendingRosterOwner(appModel: app)))
        deadline?.resume()
        await indicator.value
        XCTAssertTrue(model.showsRefreshIndicator(for: model.pendingRosterOwner(appModel: app)))

        app.apply(.connected(account), to: .operator, route: nil)
        let travel = OpenClawChatSessionEntry(key: "agent:main:travel", kind: "direct", label: "Travel")
        model.testRosterLoad = { .init(sessions: [atlas, travel], isCached: false) }
        let rowsUpdated = expectation(description: "The roster does not wait for pin preferences")
        withObservationTracking { _ = model.sessions } onChange: { rowsUpdated.fulfill() }
        let pinsStarted = expectation(description: "Pin preferences are still in flight")
        var releasePins: CheckedContinuation<IOSSidebarPins?, Never>?
        let refresh = Task {
            await model.refresh(appModel: app) { _ in
                await withCheckedContinuation { continuation in
                    releasePins = continuation
                    pinsStarted.fulfill()
                }
            }
        }
        let settled = await XCTWaiter.fulfillment(of: [pinsStarted, rowsUpdated], timeout: 2)
        XCTAssertEqual(settled, .completed)
        XCTAssertFalse(model.showsRefreshIndicator(for: model.pendingRosterOwner(appModel: app)))
        releasePins?.resume(returning: nil)
        await refresh.value
        model.testRosterLoad = { throw URLError(.timedOut) }
        await model.refreshSessions(appModel: app)
        XCTAssertNil(model.pendingRosterOwner(appModel: app))
        XCTAssertNil(model.sessionErrorText)
        XCTAssertEqual(model.sessions.map(\.key), [atlas.key, travel.key])
    }

    private func exerciseDrawer(scheme: ColorScheme) async throws {
        let theme = scheme == .dark ? "dark" : "light"
        let app = NodeAppModel()
        let controller = GatewayConnectionController(appModel: app, startDiscovery: false)
        let model = RootSidebarModel()
        func row(_ name: String, updated: Double) -> OpenClawChatSessionEntry {
            let key = "agent:main:\(name.lowercased())"
            return .init(key: key, kind: "direct", updatedAt: updated, sessionId: key, label: name)
        }
        let atlas = row("Atlas", updated: 2), archive = row("Almanac", updated: 1), inbox = row("Inbox", updated: 3)
        model.applyRoster(.init(sessions: [inbox, atlas], isCached: true, isComplete: false))
        let suite = "SidebarStartupPinsTests-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let sidebar = RootSidebar(
            model: model,
            selectedDestination: .chat,
            isSidebarVisible: true,
            selectDestination: { _ in },
            selectSession: { _ in },
            openPagesEditor: {},
            openSearch: {})
            .environment(app).environment(controller).defaultAppStorage(defaults)
            .environment(\.colorScheme, scheme)
        let host = UIHostingController(rootView: sidebar)
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 340, height: 850))
        host.overrideUserInterfaceStyle = scheme == .dark ? .dark : .light
        window.overrideUserInterfaceStyle = host.overrideUserInterfaceStyle
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true }

        func image() -> UIImage {
            host.view.setNeedsLayout()
            host.view.layoutIfNeeded()
            return UIGraphicsImageRenderer(size: window.bounds.size).image { _ in
                host.view.drawHierarchy(in: host.view.bounds, afterScreenUpdates: true)
            }
        }

        func attach(_ image: UIImage, _ name: String) {
            let attachment = XCTAttachment(image: image)
            attachment.name = "\(theme)-\(name)"
            attachment.lifetime = .keepAlways
            add(attachment)
        }

        await Task.yield()
        XCTAssertNotNil(try Self.labels(in: image())["Atlas"], "Cached conversations remain reachable offline")
        app.apply(.attemptStarted, to: .operator, route: nil)
        await Task.yield()
        let opening = image()
        attach(opening, "opening")
        let openingLabels = try Self.labels(in: opening)
        XCTAssertNil(openingLabels["Atlas"])
        XCTAssertFalse(openingLabels.keys.contains { $0.localizedCaseInsensitiveContains("Loading sessions") })
        let pinnedHeading = try XCTUnwrap(Self.heading("Pinned", in: openingLabels), "\(openingLabels.keys)")
        let sessionsHeading = try XCTUnwrap(Self.heading("Sessions", in: openingLabels), "\(openingLabels.keys)")
        let openingShortcuts = try Self.shortcuts(opening)

        app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
        let drafts = row("Drafts", updated: 0.5)
        app.personalSidebarPins = IOSSidebarPins(entries: [atlas, archive, drafts].map { "session:\($0.key)" })
        await Task.yield()
        XCTAssertNil(try Self.labels(in: image())["Atlas"], "Do not offer just the pin that happens to be in the cache")
        let rows = [inbox, atlas, archive, drafts] + [("Notes", 4.0), ("Plans", 5), ("Recipes", 6)].map(row)
        model.testRosterLoad = { .init(sessions: rows, isCached: false) }
        await model.refresh(appModel: app)
        let start = CACurrentMediaTime()
        var frames: [(Int, UIImage)] = []
        for delay in [20, 45, 90] {
            try await Task.sleep(for: .milliseconds(delay))
            let elapsed = Int((CACurrentMediaTime() - start) * 1000)
            frames.append((elapsed, image()))
        }
        for (elapsed, frame) in frames {
            attach(frame, "fade-\(elapsed)ms")
        }
        try await Task.sleep(for: .milliseconds(100))
        let ready = image()
        attach(ready, "ready")
        let readyLabels = try Self.labels(in: ready)
        let titles = Self.words(in: readyLabels)
        let expected: Set = ["Atlas", "Almanac", "Drafts", "Inbox", "Notes", "Plans", "Recipes"]
        XCTAssertTrue(titles.isSuperset(of: expected), "\(titles)")
        // The loading state shows the same headings in the same places, so nothing above a row moves.
        for (title, before) in [("Pinned", pinnedHeading), ("Sessions", sessionsHeading)] {
            let after = try XCTUnwrap(Self.heading(title, in: readyLabels))
            XCTAssertEqual(after.midY, before.midY, accuracy: 0.002, title)
        }
        XCTAssertTrue(try Self.shortcuts(ready) == openingShortcuts, "Page controls must not move when sessions appear")
        app.apply(.dropped, to: .operator, route: nil)
        try await Task.sleep(for: .milliseconds(300))
        let dropped = image()
        attach(dropped, "dropped")
        XCTAssertTrue(
            try Self.words(in: Self.labels(in: dropped)).contains("Atlas"),
            "Between reconnect attempts, show the cached roster")
    }

    private static func labels(in image: UIImage) throws -> [String: CGRect] {
        let request = VNRecognizeTextRequest()
        try VNImageRequestHandler(cgImage: XCTUnwrap(image.cgImage)).perform([request])
        var labels: [String: CGRect] = [:]
        for result in request.results ?? [] {
            if let string = result.topCandidates(1).first?.string {
                labels[string] = result.boundingBox
            }
        }
        return labels
    }

    private static func words(in labels: [String: CGRect]) -> Set<String> {
        Set(labels.keys.flatMap { $0.split(whereSeparator: { !$0.isLetter }).map(String.init) })
    }

    /// A section heading sits at the text inset, left of the page labels that follow their icons.
    private static func heading(_ title: String, in labels: [String: CGRect]) -> CGRect? {
        labels.first { $0.key.hasPrefix(title) && $0.value.minX < 0.1 }?.value
    }

    /// The page controls, not the safe-area chrome. OCR sometimes joins a leading system icon to its
    /// label, which says nothing about whether that row moved, so compare pixels.
    private static func shortcuts(_ image: UIImage) throws -> Data {
        let source = try XCTUnwrap(image.cgImage)
        let scale = image.scale
        let crop = CGRect(x: 8 * scale, y: 135 * scale, width: 220 * scale, height: 227 * scale)
        let pixels = try XCTUnwrap(source.cropping(to: crop))
        return try XCTUnwrap(UIImage(cgImage: pixels).pngData())
    }
}
