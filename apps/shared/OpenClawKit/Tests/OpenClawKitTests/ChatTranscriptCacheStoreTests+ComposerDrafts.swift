import Foundation
import GRDB
import Testing
@testable import OpenClawChatUI

private func draftAttachment(_ name: String, bytes: Int) -> OpenClawChatOutboxAttachment {
    OpenClawChatOutboxAttachment(
        type: "file",
        mimeType: "application/octet-stream",
        fileName: name,
        data: Data(repeating: 7, count: bytes))
}

private func storedDraftAttachmentCount(_ databases: OpenClawClientDatabases, gatewayID: String) async throws -> Int {
    try await databases.stateQueue.read { db in
        try Int.fetchOne(
            db,
            sql: "SELECT COUNT(*) FROM composer_draft_attachments WHERE gateway_id = ?",
            arguments: [gatewayID]) ?? 0
    }
}

extension ChatTranscriptCacheStoreTests {
    @Test func `forget and an older builds forget trigger erase only that gateways drafts`() async throws {
        let stores = ["gw-a", "gw-b", "gw-c"].map { databases.store(gatewayID: $0) }
        for store in stores {
            await store.saveComposerDraftText(key: "agent:main:main", text: "draft \(store.gatewayID)", revision: 1)
            #expect(await store.insertComposerDraftAttachment(
                key: "agent:main:main",
                attachment: draftAttachment("photo.jpg", bytes: 3),
                revision: 1) == .inserted(position: 0))
        }

        try databases.removeGatewayData(gatewayID: "gw-a")
        // An older build's commit marks the irreversible phase without knowing the draft tables.
        try databases.stageGatewayRemoval(gatewayID: "gw-c")
        try await databases.stateQueue.write { db in
            try db.execute(
                sql: "UPDATE forgotten_gateways SET cleanup_phase = 2 WHERE gateway_id = ?",
                arguments: ["gw-c"])
        }
        // A facade retired by Forget cannot recreate the row with a late save.
        await stores[0].retire()
        await stores[0].saveComposerDraftText(key: "agent:main:main", text: "late", revision: 2)

        #expect(await databases.store(gatewayID: "gw-a").loadComposerDraft(key: "agent:main:main") == .empty)
        #expect(await stores[2].loadComposerDraft(key: "agent:main:main") == .empty)
        #expect(try await storedDraftAttachmentCount(databases, gatewayID: "gw-a") == 0)
        #expect(try await storedDraftAttachmentCount(databases, gatewayID: "gw-c") == 0)
        let kept = try #require(await stores[1].loadComposerDraft(key: "agent:main:main"))
        #expect(kept.text == "draft gw-b" && kept.attachments.map(\.attachment.fileName) == ["photo.jpg"])
    }

    @Test func `draft budget evicts only the oldest other drafts attachments`() async throws {
        let megabyte = 1_000_000
        for (key, megabytes) in [("agent:main:a", 20), ("agent:main:b", 20), ("agent:main:edited", 9)] {
            await store.saveComposerDraftText(key: key, text: "text \(key)", revision: 1)
            #expect(await store.insertComposerDraftAttachment(
                key: key,
                attachment: draftAttachment(key, bytes: megabytes * megabyte),
                revision: 1) == .inserted(position: 0))
        }

        #expect(await store.insertComposerDraftAttachment(
            key: "agent:main:edited",
            attachment: draftAttachment("second", bytes: 9 * megabyte),
            revision: 1) == .inserted(position: 1))
        // The edited draft alone may not pass what one queued command can carry.
        #expect(await store.insertComposerDraftAttachment(
            key: "agent:main:edited",
            attachment: draftAttachment("too much", bytes: 23 * megabyte),
            revision: 1) == .draftFull)

        let oldest = try #require(await store.loadComposerDraft(key: "agent:main:a"))
        let newer = try #require(await store.loadComposerDraft(key: "agent:main:b"))
        let edited = try #require(await store.loadComposerDraft(key: "agent:main:edited"))
        #expect(oldest.text == "text agent:main:a" && oldest.attachments.isEmpty)
        #expect(newer.text == "text agent:main:b" && newer.attachments.count == 1)
        #expect(edited.attachments.map(\.attachment.fileName) == ["agent:main:edited", "second"])
    }

    @Test func `an enqueue consumes only the revision and attachments it carried`() async throws {
        let key = "agent:main:main"
        await store.saveComposerDraftText(key: key, text: "newer typing", revision: 5)
        #expect(await store.insertComposerDraftAttachment(
            key: key, attachment: draftAttachment("sent.jpg", bytes: 4), revision: 5) == .inserted(position: 0))
        #expect(await store.insertComposerDraftAttachment(
            key: key, attachment: draftAttachment("kept.jpg", bytes: 4), revision: 5) == .inserted(position: 1))

        #expect(await store.enqueueCommand(
            outboxTestCommand(id: "older", text: "older typing", createdAt: 1),
            consumingComposerDraft: .init(draftKey: key, revision: 4, attachmentPositions: [0])))
        let afterOlderSend = try #require(await store.loadComposerDraft(key: key))
        #expect(afterOlderSend.text == "newer typing" && afterOlderSend.revision == 5)
        #expect(afterOlderSend.attachments.map(\.attachment.fileName) == ["kept.jpg"])

        #expect(await store.enqueueCommand(
            outboxTestCommand(id: "newer", text: "newer typing", createdAt: 2),
            consumingComposerDraft: .init(draftKey: key, revision: 5, attachmentPositions: [1])))
        #expect(await store.loadComposerDraft(key: key) == .empty)
        #expect(await store.loadCommands().map(\.id) == ["older", "newer"])
    }
}

extension ChatTranscriptCacheStoreTests {
    @Test func `attachment moves reuse the space held by the source`() async throws {
        let key = "main"
        let pageSize = try await databases.stateQueue.read { db in
            try #require(try Int.fetchOne(db, sql: "PRAGMA page_size"))
        }
        let file = draftAttachment("note.m4a", bytes: 24 * pageSize)
        #expect(await store.insertComposerDraftAttachment(
            key: key, attachment: file, revision: 1) == .inserted(position: 0))
        try await databases.stateQueue.writeWithoutTransaction { db in
            let pages = try #require(try Int.fetchOne(db, sql: "PRAGMA page_count"))
            let limit = try Int.fetchOne(db, sql: "PRAGMA max_page_count = \(pages + 8)")
            try #require(limit == pages + 8)
        }

        let command = outboxCommand(id: "send", text: "note", attachments: [file])
        try #require(await store.enqueueCommand(
            command,
            consumingComposerDraft: .init(draftKey: key, revision: 1, attachmentPositions: [0])))
        #expect(await store.loadComposerDraft(key: key) == .empty)
        #expect(await store.loadCommands().first?.attachments == [file])

        let result = await store.cancelCommand(id: command.id, moveToDraftKey: key, revision: 2)
        #expect(result == .moved(attachments: [.init(position: 0, attachment: file)]))
        #expect(await store.loadCommands().isEmpty)
        #expect(await store.loadComposerDraft(key: key)?.attachments.map(\.attachment) == [file])
    }

    @Test func `a held row moves to the draft only for the attempt the Gateway withdrew`() async throws {
        let key = "agent:main:main"
        #expect(await store.enqueueCommand(outboxCommand(id: "held", text: "held text", status: .awaitingConfirmation)))
        let attempt = try #require(await store.loadCommands().first?.attemptVersion)
        #expect(await store.cancelCommand(id: "held", moveToDraftKey: key, revision: 1) == .missing)
        #expect(await store.cancelCommand(
            id: "held", moveToDraftKey: key, revision: 1, withdrawnAttempt: attempt + 1) == .missing)
        #expect(await store.cancelCommand(
            id: "held", moveToDraftKey: key, revision: 1, withdrawnAttempt: attempt) == .moved(attachments: []))
        #expect(await store.loadCommands().isEmpty)
        #expect(await store.loadComposerDraft(key: key)?.text == "held text")
    }

    @Test func `edit moves a queued row below the draft in one write`() async throws {
        let key = "agent:main:main"
        await store.saveComposerDraftText(key: key, text: "typed", revision: 3)
        #expect(await store.insertComposerDraftAttachment(
            key: key, attachment: draftAttachment("typed.jpg", bytes: 4), revision: 3) == .inserted(position: 0))
        #expect(await store.enqueueCommand(outboxCommand(
            id: "queued", text: "queued text", attachments: [draftAttachment("queued.jpg", bytes: 5)])))

        let result = await store.cancelCommand(id: "queued", moveToDraftKey: key, revision: 4)

        #expect(result == .moved(
            attachments: [.init(position: 1, attachment: draftAttachment("queued.jpg", bytes: 5))]))
        #expect(await store.loadCommands().isEmpty)
        let draft = try #require(await store.loadComposerDraft(key: key))
        #expect(draft.text == "typed\n\nqueued text" && draft.revision == 4)
        #expect(draft.attachments.map(\.attachment.fileName) == ["typed.jpg", "queued.jpg"])
    }

    @Test func `a branch change leaves unconfirmed and parked messages out of the draft`() async throws {
        let key = "agent:main:main"
        let unconfirmedError = OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError
        // A live send that may have landed is stored failed without an unacknowledged-send mark.
        #expect(await store.enqueueCommand(outboxCommand(
            id: "ambiguous",
            text: "ambiguous",
            status: .failed,
            lastError: unconfirmedError)))
        #expect(await store.cancelCommand(id: "ambiguous", moveToDraftKey: key, revision: 1) == .missing)
        #expect(await store.enqueueCommand(outboxCommand(id: "queued", text: "queued")))
        let parked = try #require(await store.confirmBranchChange(
            .init(sessionKey: "main", agentID: "main"), activeLeafEntryID: "leaf-2", lastError: "Branch changed"))
        #expect(parked.first { $0.id == "ambiguous" }?.lastError == unconfirmedError)
        #expect(await store.cancelCommand(id: "queued", moveToDraftKey: key, revision: 1) == .missing)

        #expect(await store.cancelCommand(id: "ambiguous", moveToDraftKey: key, revision: 1) == .missing)
        #expect(await store.loadCommands().map(\.id) == ["ambiguous", "queued"])
        #expect(await store.loadComposerDraft(key: key) == .empty)
    }

    @Test func `restore never evicts other drafts and edit does`() async {
        let key = "agent:main:main"
        let megabyte = 1_000_000
        #expect(await store.insertComposerDraftAttachment(
            key: "agent:main:other", attachment: draftAttachment("other.mov", bytes: 40 * megabyte), revision: 1) ==
            .inserted(position: 0))
        #expect(await store.enqueueCommand(outboxCommand(
            id: "rejected",
            text: "rejected",
            attachments: [draftAttachment("photo.mov", bytes: 15 * megabyte)],
            status: .failed,
            lastError: "rejected")))

        #expect(await store.cancelCommand(
            id: "rejected",
            moveToDraftKey: key,
            revision: 1,
            restoring: .init(attemptVersion: 1, retryCount: 0, lastError: "rejected")) == .draftFull)
        #expect(await store.loadCommands().map(\.id) == ["rejected"])
        #expect(await store.loadComposerDraft(key: "agent:main:other")?.attachments.count == 1)

        #expect(await store.cancelCommand(id: "rejected", moveToDraftKey: key, revision: 1) == .moved(
            attachments: [.init(position: 0, attachment: draftAttachment("photo.mov", bytes: 15 * megabyte))]))
        #expect(await store.loadComposerDraft(key: "agent:main:other") == .empty)
    }

    @Test(arguments: ["rejected", OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError])
    func `restore takes only the pinned failure of a row that never left the device`(
        initialError: String) async throws
    {
        let key = "agent:main:main"
        let expiredError = OpenClawChatSQLiteTranscriptCache.outboxExpiredError
        let stale = Date().timeIntervalSince1970 - OpenClawChatSQLiteTranscriptCache.outboxCommandMaxAge - 60
        #expect(await store.enqueueCommand(outboxCommand(id: "never-sent", text: "never sent", createdAt: stale)))
        #expect(await store.enqueueCommand(outboxCommand(id: "migrated", text: "migrated", createdAt: stale)))
        #expect(await store.enqueueCommand(outboxCommand(
            id: "retried", text: "retried", createdAt: stale, status: .failed, lastError: initialError)))
        // The retry expires without sending. Only a known rejection can become an ordinary expired row.
        #expect(await store.markCommandRetriedIfPresent(
            id: "retried",
            expectation: .init(attemptVersion: 1, retryCount: 0, lastError: initialError),
            agentID: "main",
            deliverySessionKey: "agent:main:main",
            routingContract: "per-sender|main|main",
            expectedSessionSettings: .init(permissionMode: nil, toolOverrides: nil),
            replacementID: nil) == .updated)
        try await databases.stateQueue.write { db in
            try db.execute(
                sql: "UPDATE outbox_commands SET created_at = ? WHERE client_uuid = 'retried'",
                arguments: [stale])
            // An older build's attempt that left no attempt-version trace.
            try db.execute(sql: "UPDATE outbox_commands SET had_unacknowledged_send = 1 WHERE client_uuid = 'migrated'")
        }
        let failed = await store.loadCommands()
        let retryError = initialError == "rejected" ? expiredError : initialError
        #expect(failed.map(\.lastError) == [expiredError, expiredError, retryError])
        let retried = try #require(failed.first { $0.id == "retried" })

        #expect(await store.cancelCommand(
            id: "retried",
            moveToDraftKey: key,
            revision: 1,
            restoring: .init(
                attemptVersion: retried.attemptVersion,
                retryCount: retried.retryCount,
                lastError: retried.lastError)) == .missing)
        let expired = OpenClawChatOutboxRetryExpectation(attemptVersion: 1, retryCount: 0, lastError: expiredError)
        #expect(await store.cancelCommand(id: "migrated", moveToDraftKey: key, revision: 1, restoring: expired) ==
            .missing)
        #expect(await store.cancelCommand(
            id: "never-sent",
            moveToDraftKey: key,
            revision: 1,
            restoring: .init(attemptVersion: 1, retryCount: 1, lastError: expiredError)) == .missing)
        #expect(await store.cancelCommand(id: "never-sent", moveToDraftKey: key, revision: 1, restoring: expired) ==
            .moved(attachments: []))
        #expect(await store.loadCommands().map(\.id) == ["migrated", "retried"])
    }
}
