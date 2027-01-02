import Foundation
import GRDB
import Observation
import Synchronization
import Testing
@testable import OpenClaw
@testable import OpenClawChatUI
@testable import OpenClawKit

@Suite(.serialized, .testWaitLimit)
struct ChatLaunchRestoreTests {
    private static let pixel = Data(base64Encoded:
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4ryDwHwAFgAIvGuEDTwAAAABJRU5ErkJggg==")

    @MainActor
    private func withSavedChat(
        rows: Int = 3,
        _ body: @MainActor (NodeAppModel, String) async throws -> Void) async throws
    {
        let gatewayID = "launch-restore-" + UUID().uuidString
        let databases = try OpenClawClientDatabases(
            directoryURL: #require(NodeAppModel.chatDatabaseDirectoryURL()))
        let store = databases.store(gatewayID: gatewayID)
        try await store.storeSessionRoutingIdentity(#require(OpenClawChatSessionRoutingIdentity(
            scope: "per-sender", mainSessionKey: "main", defaultAgentID: "main")))
        await store.storeAgentIdentities([OpenClawChatCachedAgentIdentity(
            agentID: "main",
            rosterName: "main",
            identityName: "Molty",
            emoji: nil,
            isDefault: true,
            avatar: Self.pixel)])
        await store.storeCanonicalTranscript(
            sessionKey: "main",
            agentID: "main",
            messages: (0..<rows).map { index in
                OpenClawChatMessage(
                    role: "assistant",
                    content: [OpenClawChatMessageContent(type: "text", text: "Reply \(index)")],
                    timestamp: Double(index + 1) * 1000)
            },
            canonicalMessageIdempotencyKeys: [])
        let app = NodeAppModel()
        app.connectedGatewayID = gatewayID
        defer {
            app.chatPresentation.viewModel?.detachTransport()
            app.voiceWake.stop()
            try? databases.removeGatewayData(gatewayID: gatewayID)
        }
        try await body(app, gatewayID)
    }

    @Test @MainActor func `a launch has its agent and conversation before any view draws`() async throws {
        try await self.withSavedChat { app, _ in
            let restore = try #require(app.beginChatLaunchRestore())
            app.finishChatLaunchRestore(restore, within: .seconds(10))

            let chat = try #require(app.chatPresentation.viewModel)
            #expect(chat.messages.map(\.rawText) == ["Reply 0", "Reply 1", "Reply 2"])
            #expect(chat.isShowingCachedTranscript)
            #expect(!chat.isLoading)
            #expect(app.chatPresentation.presentationAgentName == "Molty")
            #expect(app.agentAvatarImage(for: "main") != nil)
            app.setScenePhase(.active)
            app.apply(.attemptStarted, to: .operator, route: nil)
            #expect(app.completionLaunchResult(for: .opening(chat.sessionKey)) == nil)
            chat.reportChatLoadFailure(URLError(.timedOut), catchingUp: true)
            #expect(app.completionLaunchResult(for: .opening(chat.sessionKey)) == .ready)
            #expect(chat.catchUpRetry(for: chat.errorText) != nil)
            app.setScenePhase(.background)
        }
    }

    @Test @MainActor func `early launch restore adopted by a new model restores chat and reuses database`() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: "early-launch-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let gatewayID = "early-launch-" + UUID().uuidString
        let seed = try OpenClawClientDatabases(directoryURL: directory)
        let store = seed.store(gatewayID: gatewayID)
        try await store.storeSessionRoutingIdentity(#require(OpenClawChatSessionRoutingIdentity(
            scope: "per-sender", mainSessionKey: "main", defaultAgentID: "main")))
        await store.storeAgentIdentities([OpenClawChatCachedAgentIdentity(
            agentID: "main", rosterName: "main", identityName: "Molty",
            emoji: nil, isDefault: true, avatar: Self.pixel)])
        await store.storeCanonicalTranscript(
            sessionKey: "main", agentID: "main",
            messages: [OpenClawChatMessage(
                role: "assistant",
                content: [.init(type: "text", text: "Reply 0")],
                timestamp: 1000)],
            canonicalMessageIdempotencyKeys: [])
        try seed.close()

        let app = NodeAppModel()
        app.connectedGatewayID = gatewayID
        defer {
            app.chatPresentation.viewModel?.detachTransport()
            app.voiceWake.stop()
        }
        let early = try #require(NodeAppModel.beginEarlyChatLaunchRestore(
            gatewayID: gatewayID, registeredGatewayIDs: [gatewayID], directoryURL: directory))
        let restored = try #require(app.adoptEarlyChatLaunchRestore(early))
        app.finishChatLaunchRestore(restored, within: .seconds(10))
        let chat = try #require(app.chatPresentation.viewModel)
        #expect(chat.messages.map(\.rawText) == ["Reply 0"])
        #expect(app.chatPresentation.presentationAgentName == "Molty")
        let prepared = try #require(await app.prepareClientDatabases())
        #expect(prepared.directoryURL == directory)
        try? prepared.close()
    }

    @Test @MainActor func `connecting to the launch gateway keeps its chat`() async throws {
        try await self.withSavedChat { app, gatewayID in
            let restore = try #require(app.beginChatLaunchRestore())
            app.finishChatLaunchRestore(restore, within: .seconds(10))
            let chat = try #require(app.chatPresentation.viewModel)

            app.prepareForGatewayConnect(stableID: gatewayID)
            app.chatPresentation.sync(appModel: app)
            await app.chatSessionRoutingRestoreTask?.value
            app.chatPresentation.sync(appModel: app)
            #expect(app.chatPresentation.viewModel === chat)

            app.prepareForGatewayConnect(stableID: gatewayID + "-other")
            #expect(app.chatSessionRoutingContract == nil)
        }
    }

    @Test @MainActor func `the network waits for an active scene`() async throws {
        try await self.withSavedChat { app, _ in
            let restore = try #require(app.beginChatLaunchRestore())
            app.finishChatLaunchRestore(restore, within: .seconds(10))
            let chat = try #require(app.chatPresentation.viewModel)

            app.chatPresentation.sync(appModel: app)
            #expect(!chat.isLoading)
            #expect(chat.showsLatestRowsOnly)

            app.setScenePhase(.active)
            app.chatPresentation.sync(appModel: app)
            #expect(chat.isLoading)
            #expect(!chat.showsLatestRowsOnly)
            app.setScenePhase(.background)
        }
    }

    @Test @MainActor func `a slow snapshot does not hold up the saved chat`() async throws {
        try await self.withSavedChat { app, _ in
            let (held, release) = AsyncStream.makeStream(of: Void.self)
            let restore = try #require(app.beginChatLaunchRestore {
                await Task { for await _ in held {} }.value
            })
            app.finishChatLaunchRestore(restore, within: .milliseconds(1))
            #expect(app.chatPresentation.viewModel == nil)

            await app.restoreChatSessionRoutingIdentityIfNeeded()
            app.chatPresentation.sync(appModel: app)
            let chat = try #require(app.chatPresentation.viewModel)
            #expect(app.chatAgentName == "Molty")
            while chat.messages.isEmpty {
                try await Task.sleep(for: .milliseconds(10))
            }
            #expect(chat.messages.map(\.rawText) == ["Reply 0", "Reply 1", "Reply 2"])
            release.finish()
            await restore.snapshotTask?.value
        }
    }

    @Test(arguments: ["cached_messages", "cached_agent_identities"])
    func `a snapshot past its deadline gives back the database`(table: String) async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: "launch-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        let store = databases.store(gatewayID: "gateway")
        try await store.storeSessionRoutingIdentity(#require(OpenClawChatSessionRoutingIdentity(
            scope: "per-sender", mainSessionKey: "main", defaultAgentID: "main")))
        let (started, start) = AsyncStream.makeStream(of: Void.self)
        try await databases.cacheQueue.write { db in
            try db.execute(sql: """
            ALTER TABLE \(table) RENAME TO held_rows;
            CREATE VIEW \(table) AS
            WITH RECURSIVE endless(rowid) AS (SELECT 1 UNION ALL SELECT rowid + 1 FROM endless)
            SELECT rowid, 'gateway' AS gateway_id, 'main' AS session_key, 'main' AS agent_id,
                rowid AS position, '' AS payload_json, NULL AS avatar
            FROM endless WHERE rowid < 0;
            """)
            db.trace { @Sendable event in
                if case let .statement(statement) = event, statement.sql.contains("FROM \(table)") { start.yield() }
            }
        }
        let snapshot = Task.detached {
            await databases.chatLaunchSnapshot(gatewayID: "gateway") { _ in
                .init(sessionKey: "main", agentID: "main")
            }
        }
        for await _ in started {
            break
        }
        snapshot.cancel()
        #expect(await snapshot.value == nil)
        #expect(try await databases.cacheQueue.read { try Int.fetchOne($0, sql: "SELECT 1") } == 1)
    }

    @Test @MainActor func `first active scene after launch restore skips duplicate removal pass`() async throws {
        try await self.withSavedChat { app, _ in
            let restore = try #require(app.beginChatLaunchRestore())
            app.finishChatLaunchRestore(restore, within: .seconds(10))
            let databases = try #require(await app.prepareClientDatabases())
            let removalReads = Mutex(0)
            try await databases.stateQueue.write { db in
                db.trace { @Sendable event in
                    if case let .statement(statement) = event,
                       statement.sql.contains("FROM forgotten_gateways")
                    {
                        removalReads.withLock { $0 += 1 }
                    }
                }
            }
            defer {
                Task { try? await databases.stateQueue.write { $0.trace(nil) } }
            }

            app.setScenePhase(.active)
            #expect(removalReads.withLock { $0 } == 0)

            app.setScenePhase(.background)
            app.setScenePhase(.active)
            #expect(removalReads.withLock { $0 } == 1)

            // An unfinished removal left pending by startup still retries on activation.
            try databases.stageGatewayRemoval(gatewayID: "gw-unfinished")
            databases.resolvePendingGatewayRemovals(
                registeredGatewayIDs: ["gw-unfinished"], excludingActiveGatewayIDs: ["gw-unfinished"])
            #expect(databases.hasUnfinishedGatewayRemovals)
            databases.resolvePendingGatewayRemovals(registeredGatewayIDs: ["gw-unfinished"])
            #expect(!databases.hasUnfinishedGatewayRemovals)
            app.setScenePhase(.background)
        }
    }

    @Test @MainActor func `the first frame gets only the rows that fill the screen`() {
        let messages = (0..<200).map { index in
            OpenClawChatMessage(
                role: index.isMultiple(of: 2) ? "user" : "assistant",
                content: [OpenClawChatMessageContent(type: "text", text: String(repeating: "word ", count: 400))],
                timestamp: Double(index))
        }
        let groups = ChatAssistantRunGroup.build(
            messages.map(ChatTranscriptRow.message),
            tools: [],
            liveRunID: nil,
            hasLiveContent: false,
            searchActive: false)
        let cells = ChatAssistantListCell.cells(groups[...])
        let shown = cells.latest(filling: ChatLaunchRows.height)
        #expect(shown.count < 12)
        #expect(shown.last?.id == cells.last?.id)
        #expect(cells.latest(filling: .infinity).count == cells.count)
    }
}

struct StoredPreferenceTests {
    @Test @MainActor func `only a changed value redraws`() throws {
        let suite = "StoredPreferenceTests-" + UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = StoredPreferences(defaults)
        let entry = preferences.entry("wrap", default: false)
        func redraws(_ change: () -> Void) -> Bool {
            let redrawn = Mutex(false)
            withObservationTracking { _ = entry.value } onChange: { redrawn.withLock { $0 = true } }
            change()
            return redrawn.withLock { $0 }
        }
        #expect(!redraws { defaults.set("other", forKey: "unrelated") })
        #expect(!redraws { defaults.set(false, forKey: "wrap") })
        #expect(redraws { defaults.set(true, forKey: "wrap") })
        #expect(entry.value)
        #expect(redraws { defaults.removeObject(forKey: "wrap") })
        #expect(!entry.value)

        let optional = preferences.entry("trace", default: Bool?.none)
        #expect(optional.value == nil)
        defaults.set("YES", forKey: "trace")
        #expect(optional.value == true)
    }
}
