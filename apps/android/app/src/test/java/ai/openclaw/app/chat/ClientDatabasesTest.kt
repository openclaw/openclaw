package ai.openclaw.app.chat

import ai.openclaw.app.ui.chat.CHAT_COMPOSER_DRAFT_SNAPSHOT_MAX_CHARS
import ai.openclaw.app.ui.chat.CHAT_COMPOSER_MAX_DRAFT_OWNERS
import ai.openclaw.app.ui.chat.ChatComposerStateStore
import ai.openclaw.app.ui.chat.ChatComposerTextDraftStore
import ai.openclaw.app.ui.chat.chatComposerTextDraftsFromSnapshot
import android.database.sqlite.SQLiteDatabase
import androidx.room3.RoomDatabase
import androidx.room3.executeSQL
import androidx.room3.useReaderConnection
import androidx.room3.useWriterConnection
import androidx.room3.withWriteTransaction
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import java.util.UUID

@RunWith(RobolectricTestRunner::class)
class ClientDatabasesTest {
  @Test
  fun draftTextImportsSurvivingStateOnceAndReopensWithoutAnActivityCheckpoint() =
    runTest {
      val names = databaseNames()
      val owner = ChatComposerOwner("gateway-a", "main", "agent:main:existing")
      val legacy = ChatComposerTextDraftStore().also { it[owner] = "Existing draft stays here" }.snapshot()
      withDatabases(names) { databases ->
        val binding = databases.prepareComposerDrafts().bind(legacy)
        val state = ChatComposerTextDraftStore(chatComposerTextDraftsFromSnapshot(binding.initial), binding::save)
        assertEquals("Existing draft stays here", state[owner])
        state[owner] = "Edited after restore"
        binding.flush()
        assertEquals(1, databases.clientStateDatabase().userVersion())
      }
      withCleanDatabases(names) { databases ->
        val binding = databases.prepareComposerDrafts().bind(legacy)
        val state = ChatComposerTextDraftStore(chatComposerTextDraftsFromSnapshot(binding.initial), binding::save)
        assertEquals("Edited after restore", state[owner])
        state[owner] = ""
        binding.flush()
        val restored = ChatComposerTextDraftStore(chatComposerTextDraftsFromSnapshot(databases.prepareComposerDrafts().bind(legacy).initial))
        assertEquals("", restored[owner])
      }
    }

  @Test
  fun admittedSendsStayClearedAfterRestartWithoutLosingLaterOrOtherDrafts() =
    runTest {
      val names = databaseNames()
      val sent = ChatComposerOwner("gateway-a", "main", "agent:main:sent")
      val edited = sent.copy(sessionKey = "agent:main:edited")
      val parked = sent.copy(sessionKey = "agent:main:parked")
      val retyped = sent.copy(sessionKey = "agent:main:retyped")
      val standalone = sent.copy(sessionKey = "agent:main:standalone")
      try {
        withDatabases(names) { databases ->
          val binding = databases.prepareComposerDrafts().bind(null)
          val state = ChatComposerStateStore(chatComposerTextDraftsFromSnapshot(binding.initial), binding::save)
          state.textDrafts[parked] = "Other existing draft"
          state.textDrafts[sent] = "Send once"
          binding.flush()
          val database = databases.clientStateDatabase()
          database.withWriteTransaction {
            executeSQL("CREATE TRIGGER reject_composer_checkpoint BEFORE UPDATE OF composerDraftCheckpoint ON outbox_branch_scopes BEGIN SELECT RAISE(FAIL, 'synthetic draft write failure'); END")
          }
          val request = requireNotNull(state.beginSend(sent).request)
          assertTrue(runCatching { binding.flush() }.isFailure)

          suspend fun admit() =
            databases.commandOutbox().enqueue(
              gatewayId = "gateway-a",
              sessionKey = sent.sessionKey,
              text = request.message,
              thinkingLevel = "off",
              nowMs = 1,
              ownerAgentId = sent.agentId,
              idempotencyKey = request.commandId,
            )
          assertTrue(runCatching { admit() }.isFailure)
          assertTrue(databases.commandOutbox().load("gateway-a").isEmpty())
          assertFalse(databases.commandOutbox().wasAdmitted(request.commandId))
          database.withWriteTransaction { executeSQL("DROP TRIGGER reject_composer_checkpoint") }
          assertTrue(admit() is ChatOutboxEnqueueResult.Queued)
        }
        withDatabases(names) { databases ->
          val binding = databases.prepareComposerDrafts().bind(null)
          val state = ChatComposerStateStore(chatComposerTextDraftsFromSnapshot(binding.initial), binding::save)
          assertEquals("", state.textDrafts[sent])
          assertEquals("Other existing draft", state.textDrafts[parked])
          state.textDrafts[edited] = "Send once"
          val request = requireNotNull(state.beginSend(edited).request)
          binding.flush()
          state.textDrafts[edited] = "Words typed after Send"
          binding.flush()
          assertTrue(
            RoomChatCommandOutbox(databases.clientStateDatabase()).enqueue(
              gatewayId = "gateway-a",
              sessionKey = edited.sessionKey,
              text = request.message,
              thinkingLevel = "off",
              nowMs = 2,
              ownerAgentId = edited.agentId,
              idempotencyKey = request.commandId,
            ) is ChatOutboxEnqueueResult.Queued,
          )
          for ((owner, input) in listOf(retyped to "Keep this text", standalone to "Separate content")) {
            state.textDrafts[owner] = "Keep this text"
            binding.flush()
            val database = databases.clientStateDatabase()
            database.withWriteTransaction {
              executeSQL("CREATE TRIGGER reject_composer_checkpoint BEFORE UPDATE OF composerDraftCheckpoint ON outbox_branch_scopes BEGIN SELECT RAISE(FAIL, 'synthetic draft write failure'); END")
            }
            val commandId = owner.sessionKey
            assertTrue(state.textDrafts.beginAdmission(commandId, owner, input))
            if (owner == retyped) state.textDrafts[owner] = "Keep this text"
            assertTrue(runCatching { binding.flush() }.isFailure)
            database.withWriteTransaction { executeSQL("DROP TRIGGER reject_composer_checkpoint") }
            assertTrue(
              databases.commandOutbox().enqueue(
                gatewayId = "gateway-a",
                sessionKey = owner.sessionKey,
                text = input,
                thinkingLevel = "off",
                nowMs = 3,
                ownerAgentId = owner.agentId,
                idempotencyKey = commandId,
              ) is ChatOutboxEnqueueResult.Queued,
            )
          }
        }
        withDatabases(names) { databases ->
          val binding = databases.prepareComposerDrafts().bind(null)
          val state = ChatComposerStateStore(chatComposerTextDraftsFromSnapshot(binding.initial), binding::save)
          assertEquals(1, state.recoveredSends().size)
          for (pending in state.recoveredSends()) {
            assertTrue(databases.commandOutbox().wasAdmitted(pending.commandId))
            state.resolveRecoveredSend(pending.commandId, pending.owner, admitted = true)
          }
          binding.flush()
          assertEquals("", state.textDrafts[sent])
          assertEquals("Words typed after Send", state.textDrafts[edited])
          assertEquals("Other existing draft", state.textDrafts[parked])
          assertEquals("Keep this text", state.textDrafts[retyped])
          assertEquals("Keep this text", state.textDrafts[standalone])
          assertEquals(4, databases.commandOutbox().load("gateway-a").size)
          val reopened = ChatComposerTextDraftStore(chatComposerTextDraftsFromSnapshot(databases.prepareComposerDrafts().bind(null).initial))
          assertEquals("", reopened[sent])
          assertEquals("Words typed after Send", reopened[edited])
        }
      } finally {
        delete(names)
      }
    }

  @Test
  fun sessionAndGatewayRemovalSettleQueuedDraftWritesBeforeClearingTheirOwners() =
    runTest {
      val names = databaseNames()
      val deleted = ChatComposerOwner("gateway-a", "main", "agent:main:deleted")
      val sibling = deleted.copy(sessionKey = "agent:main:kept")
      val other = deleted.copy(gatewayStableId = "gateway-b")
      withDatabases(names, setOf("gateway-a", "gateway-b")) { databases ->
        val binding = databases.prepareComposerDrafts().bind(null)
        val state = ChatComposerTextDraftStore(chatComposerTextDraftsFromSnapshot(binding.initial), binding::save)
        state[deleted] = "Deleted chat draft"
        state[sibling] = "Other chat draft"
        state[other] = "Other Gateway draft"
        databases.commandOutbox().deleteForSession("gateway-a", deleted.sessionKey, "main")
        val afterDelete = ChatComposerTextDraftStore(chatComposerTextDraftsFromSnapshot(databases.prepareComposerDrafts().bind(null).initial))
        assertEquals("", afterDelete[deleted])
        assertEquals("Other chat draft", afterDelete[sibling])
        assertEquals("Other Gateway draft", afterDelete[other])
        RoomChatCommandOutbox(databases.clientStateDatabase()).deleteForSession("gateway-a", sibling.sessionKey, "main")
        val olderReaderDelete = chatComposerTextDraftsFromSnapshot(databases.prepareComposerDrafts().bind(null).initial)
        assertFalse(olderReaderDelete.drafts.containsKey(sibling))
        assertEquals("Other Gateway draft", olderReaderDelete.drafts[other])
        databases.commitGatewayRemoval("gateway-a")
      }
      withCleanDatabases(names, setOf("gateway-b")) { databases ->
        val restored = ChatComposerTextDraftStore(chatComposerTextDraftsFromSnapshot(databases.prepareComposerDrafts().bind(null).initial))
        assertEquals("", restored[deleted])
        assertEquals("", restored[sibling])
        assertEquals("Other Gateway draft", restored[other])
      }
    }

  @Test
  fun overlappingComposersKeepNewerTextAndShareTheExistingCheckpointLimits() =
    runTest {
      withCleanDatabases(databaseNames()) { databases ->
        val first = databases.prepareComposerDrafts().bind(null)
        val second = databases.prepareComposerDrafts().bind(null)
        val a = ChatComposerTextDraftStore(chatComposerTextDraftsFromSnapshot(first.initial), first::save)
        val b = ChatComposerTextDraftStore(chatComposerTextDraftsFromSnapshot(second.initial), second::save)
        val owner = ChatComposerOwner("gateway-a", "main", "agent:main:shared")
        a[owner] = "First words"
        first.flush()
        b[owner] = "Newer words"
        second.flush()
        val database = databases.clientStateDatabase()
        database.withWriteTransaction {
          executeSQL("CREATE TRIGGER reject_composer_checkpoint BEFORE UPDATE OF composerDraftCheckpoint ON outbox_branch_scopes BEGIN SELECT RAISE(FAIL, 'synthetic draft write failure'); END")
        }
        assertTrue(a.beginAdmission("older-activity-send", owner, "First words"))
        assertTrue(runCatching { first.flush() }.isFailure)
        database.withWriteTransaction { executeSQL("DROP TRIGGER reject_composer_checkpoint") }
        assertTrue(
          databases.commandOutbox().enqueue(
            gatewayId = "gateway-a",
            sessionKey = owner.sessionKey,
            text = "First words",
            thinkingLevel = "off",
            nowMs = 1,
            ownerAgentId = owner.agentId,
            idempotencyKey = "older-activity-send",
          ) is ChatOutboxEnqueueResult.Queued,
        )
        a.resolveAdmission("older-activity-send", admitted = true)
        first.flush()
        assertEquals("Newer words", chatComposerTextDraftsFromSnapshot(databases.prepareComposerDrafts().bind(null).initial).drafts[owner])
        for (index in 0..CHAT_COMPOSER_MAX_DRAFT_OWNERS) {
          a[owner.copy(sessionKey = "agent:main:bounded-$index")] = "Draft $index"
        }
        first.flush()
        assertEquals(CHAT_COMPOSER_MAX_DRAFT_OWNERS, chatComposerTextDraftsFromSnapshot(databases.prepareComposerDrafts().bind(null).initial).drafts.size)
        for (index in 1..3) a[owner.copy(sessionKey = "agent:main:large-$index")] = "x".repeat(24 * 1024)
        first.flush()
        val saved = databases.prepareComposerDrafts().bind(null).initial
        assertTrue(saved.sumOf(String::length) <= CHAT_COMPOSER_DRAFT_SNAPSHOT_MAX_CHARS)
        val restored = chatComposerTextDraftsFromSnapshot(saved)
        assertFalse(restored.drafts.containsKey(owner.copy(sessionKey = "agent:main:large-1")))
        assertEquals("x".repeat(24 * 1024), restored.drafts[owner.copy(sessionKey = "agent:main:large-3")])
      }
    }

  @Test
  fun cancelledAdmissionWaitsForDraftOrderingWithoutWritingTheMessage() =
    runTest {
      withCleanDatabases(databaseNames()) { databases ->
        val binding = databases.prepareComposerDrafts().bind(null)
        val drafts = ChatComposerTextDraftStore(chatComposerTextDraftsFromSnapshot(binding.initial), binding::save)
        binding.flush()
        val entered = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val holder =
          launch {
            databases.clientStateDatabase().withWriteTransaction {
              entered.complete(Unit)
              release.await()
            }
          }
        try {
          entered.await()
          val owner = ChatComposerOwner("gateway-a", "main", "agent:main:kept")
          drafts[owner] = "Keep this draft"
          val admission =
            launch(start = CoroutineStart.UNDISPATCHED) {
              databases.commandOutbox().enqueue(
                gatewayId = "gateway-a",
                sessionKey = owner.sessionKey,
                text = "Cancelled send",
                thinkingLevel = "off",
                nowMs = 1,
                ownerAgentId = "main",
                idempotencyKey = "cancelled-command",
              )
            }
          admission.cancelAndJoin()
          release.complete(Unit)
          holder.join()
          binding.flush()
          val restored = ChatComposerTextDraftStore(chatComposerTextDraftsFromSnapshot(databases.prepareComposerDrafts().bind(null).initial))
          assertTrue(databases.commandOutbox().load("gateway-a").isEmpty())
          assertFalse(databases.commandOutbox().wasAdmitted("cancelled-command"))
          assertEquals("Keep this draft", restored[owner])
        } finally {
          release.complete(Unit)
          holder.join()
        }
      }
    }

  @Test
  fun retainedStoresRejectOperationsAfterDatabaseOwnerCloses() =
    runTest {
      withCleanDatabases(databaseNames()) { databases ->
        val cache = databases.transcriptCache()
        val outbox = databases.commandOutbox()
        seedGateway(databases, "gateway-a", "retained")
        databases.close()

        val operations: List<suspend () -> Any?> =
          listOf(
            { cache.loadTranscript("gateway-a", "main", "main") },
            { cache.loadSessions("", "main") },
            { outbox.load("gateway-a") },
            { outbox.confirmDeliveredAttempts(emptyMap()) },
            { outbox.demoteSessionMutationToReconciliationState("", ChatOutboxScope("main", "main")) },
          )
        for (operation in operations) {
          val failure = runCatching { operation() }.exceptionOrNull()
          assertTrue(failure is IllegalStateException)
          assertEquals("Android client databases are closed", failure?.message)
        }
      }
    }

  @Test
  fun deferredOutboxPersistsAtomicMutationDemotion() =
    runTest {
      val names = databaseNames()
      val scope = ChatOutboxScope("main", "main")
      withDatabases(names) { databases ->
        val outbox = databases.commandOutbox()
        val lease = requireNotNull(outbox.beginSessionMutation("gateway-a", scope, nowMs = 1_000))

        val state = requireNotNull(outbox.demoteSessionMutationToReconciliationState("gateway-a", scope, lease))

        assertTrue(state.needsReconciliation)
        assertNull(state.switchPendingSinceMs)
      }
      withCleanDatabases(names) { reopened ->
        val persisted = requireNotNull(reopened.commandOutbox().branchState("gateway-a", scope))
        assertTrue(persisted.needsReconciliation)
        assertNull(persisted.switchPendingSinceMs)
      }
    }

  @Test
  fun v2DurableRowsImportIntoClientStateWhileLegacyCacheIsDiscarded() =
    runTest {
      val names = databaseNames()
      val context = RuntimeEnvironment.getApplication()
      createV2Fixture(context.getDatabasePath(names.legacy).path)

      withCleanDatabases(names, setOf("gateway-test")) { databases ->
        assertEquals(3, databases.gatewayCacheDatabase().userVersion())
        assertEquals(1, databases.clientStateDatabase().userVersion())

        val rows = databases.commandOutbox().load("gateway-test").associateBy { it.id }
        val pristine = rows.getValue("pristine")
        assertEquals(ChatOutboxStatus.Failed, pristine.status)
        assertEquals(OUTBOX_OWNER_CHANGED_ERROR, pristine.lastError)
        assertNull(pristine.ownerAgentId)
        assertNull(pristine.gatedEpoch)
        assertTrue(pristine.attachments.isEmpty())

        for (id in listOf("legacy-queued-error", "interrupted-send")) {
          val migrated = rows.getValue(id)
          assertEquals(ChatOutboxStatus.Failed, migrated.status)
          assertEquals(OUTBOX_DELIVERY_UNCONFIRMED_ERROR, migrated.lastError)
        }
        val alreadyFailed = rows.getValue("already-failed")
        assertEquals(ChatOutboxStatus.Failed, alreadyFailed.status)
        assertEquals("original failure", alreadyFailed.lastError)
        val accepted = rows.getValue("accepted")
        assertEquals(ChatOutboxStatus.Failed, accepted.status)
        assertEquals(OUTBOX_DELIVERY_UNCONFIRMED_ERROR, accepted.lastError)
        val explicitOwner = rows.getValue("explicit-owner")
        assertEquals(ChatOutboxStatus.Queued, explicitOwner.status)
        assertEquals("ops", explicitOwner.ownerAgentId)
        databases.commandOutbox().deleteForSession("gateway-test", "agent:ops:side", "ops")
        assertTrue(databases.commandOutbox().load("gateway-test").none { it.id == explicitOwner.id })

        val legacyCommand = rows.getValue("legacy-command")
        assertEquals(ChatOutboxStatus.Failed, legacyCommand.status)
        assertEquals(OUTBOX_GATED_EPOCH_NEVER, legacyCommand.gatedEpoch)
        assertEquals(OUTBOX_OWNER_CHANGED_ERROR, legacyCommand.lastError)

        // Legacy gateway snapshots are disposable and never cross into the new cache file.
        assertTrue(databases.transcriptCache().loadSessions("gateway-test", "main").isEmpty())
        assertTrue(databases.transcriptCache().loadTranscript("gateway-test", "main", "main").isEmpty())
        assertFalse(context.getDatabasePath(names.legacy).exists())
        assertTrue(context.getDatabasePath(names.cache).exists())
        assertTrue(context.getDatabasePath(names.state).exists())
      }
    }

  @Test
  fun v8AttachmentBytesAndAdmissionReceiptsImportOnceAndSurviveReopen() =
    runTest {
      val names = databaseNames()
      val context = RuntimeEnvironment.getApplication()
      createV2Fixture(context.getDatabasePath(names.legacy).path)
      val bytes = ByteArray((OUTBOX_ATTACHMENT_CHUNK_BYTES * 9) + 77) { (it % 127).toByte() }
      addV8AttachmentFixture(names.legacy, bytes)

      withDatabases(names, setOf("gateway-test")) { first ->
        val loaded = first.commandOutbox().loadAttachments("media-command")
        assertEquals(1, loaded.size)
        assertTrue(bytes.contentEquals(loaded.single().bytes))
        assertTrue(first.commandOutbox().wasAdmitted("media-command"))
      }

      // Recreate stale legacy state to model an interrupted deletion after the import committed.
      createV2Fixture(context.getDatabasePath(names.legacy).path)
      addV8AttachmentFixture(names.legacy, byteArrayOf(99))
      withCleanDatabases(names, setOf("gateway-test")) { reopened ->
        val loaded = reopened.commandOutbox().loadAttachments("media-command")
        assertEquals(1, loaded.size)
        assertTrue(bytes.contentEquals(loaded.single().bytes))
        assertTrue(reopened.commandOutbox().wasAdmitted("media-command"))
        assertFalse(context.getDatabasePath(names.legacy).exists())
      }
    }

  @Test
  fun cacheFormatMismatchRebuildsWithoutTouchingClientState() =
    runTest {
      val names = databaseNames()
      val context = RuntimeEnvironment.getApplication()
      withDatabases(names) { first ->
        first.transcriptCache().saveTranscript(
          gatewayId = "gateway-a",
          agentId = "main",
          sessionKey = "main",
          messages = listOf(cachedMessage("cache me")),
        )
        first.enqueue("gateway-a", "preserve me")
      }

      SQLiteDatabase.openDatabase(context.getDatabasePath(names.cache).path, null, SQLiteDatabase.OPEN_READWRITE).use {
        it.version = 99
      }

      withCleanDatabases(names) { reopened ->
        assertTrue(reopened.transcriptCache().loadTranscript("gateway-a", "main", "main").isEmpty())
        assertEquals(listOf("preserve me"), reopened.commandOutbox().load("gateway-a").map { it.text })
      }
    }

  @Test
  fun clientStateFormatMismatchFailsClosedWithoutDeletingDurableFile() =
    runTest {
      val names = databaseNames()
      val context = RuntimeEnvironment.getApplication()
      withDatabases(names) { first ->
        seedGateway(first, "gateway-a", "preserve")
      }

      val statePath = context.getDatabasePath(names.state).path
      SQLiteDatabase.openDatabase(statePath, null, SQLiteDatabase.OPEN_READWRITE).use {
        it.version = 99
      }

      val failedOpen = open(names)
      val failure = runCatching { failedOpen.clientStateDatabase() }
      failedOpen.close()
      assertTrue(failure.isFailure)
      assertTrue(context.getDatabasePath(names.state).exists())
      SQLiteDatabase.openDatabase(statePath, null, SQLiteDatabase.OPEN_READONLY).use {
        assertEquals(99, it.version)
        it.rawQuery("SELECT text FROM outbox_commands", null).use { rows ->
          assertTrue(rows.moveToFirst())
          assertEquals("preserve", rows.getString(0))
        }
      }
      delete(names)
    }

  @Test
  fun cancelledCacheOpenPreservesTheExistingOfflineTranscript() =
    runTest {
      val names = databaseNames()
      val context = RuntimeEnvironment.getApplication()
      withDatabases(names) { first -> seedGateway(first, "gateway-a", "offline transcript") }

      val attempt =
        launch(start = CoroutineStart.UNDISPATCHED) {
          currentCoroutineContext().cancel()
          GatewayCacheDatabase.open(context, names.cache).close()
        }
      attempt.join()
      assertTrue(attempt.isCancelled)
      assertTrue(context.getDatabasePath(names.cache).exists())

      withCleanDatabases(names) { reopened ->
        assertEquals(
          listOf("offline transcript"),
          reopened.transcriptCache().loadTranscript("gateway-a", "main", "main").map { it.content.single().text },
        )
      }
    }

  @Test
  fun failedGatewayRemovalRollsBackTheNestedOutboxPurgeAndItsPhase() =
    runTest {
      val names = databaseNames()
      val bytes = byteArrayOf(1, 2, 3)
      withDatabases(names) { first ->
        seedGateway(first, "gateway-a", "keep cached")
        first.commandOutbox().enqueue(
          gatewayId = "gateway-a",
          sessionKey = "main",
          text = "keep attachment",
          thinkingLevel = "off",
          nowMs = 2,
          ownerAgentId = "main",
          idempotencyKey = "purge-admission",
          attachments = listOf(OutboxAttachmentPayload("image", "image/png", "keep.png", null, bytes)),
        )
        first.stageGatewayRemoval("gateway-a")
        val state = first.clientStateDatabase()
        state.useWriterConnection {
          it.executeSQL(
            "CREATE TRIGGER fail_removal_commit BEFORE INSERT ON gateway_removals " +
              "WHEN NEW.phase = 'cache-pending' BEGIN SELECT RAISE(ABORT, 'removal failed'); END",
          )
        }

        val failure = runCatching { first.commitGatewayRemoval("gateway-a") }
        assertTrue(
          failure
            .exceptionOrNull()
            ?.message
            .orEmpty()
            .contains("removal failed"),
        )
        assertEquals(listOf(GatewayRemovalEntity("gateway-a", "staged")), state.controlDao().gatewayRemovals())
        state.useWriterConnection { it.executeSQL("DROP TRIGGER fail_removal_commit") }
      }

      withCleanDatabases(names) { reopened ->
        assertEquals(listOf("keep cached", "keep attachment"), reopened.commandOutbox().load("gateway-a").map { it.text })
        assertTrue(
          bytes.contentEquals(
            reopened
              .commandOutbox()
              .loadAttachments("purge-admission")
              .single()
              .bytes,
          ),
        )
        assertTrue(reopened.commandOutbox().wasAdmitted("purge-admission"))
        assertEquals(listOf("keep cached"), reopened.transcriptCache().loadTranscript("gateway-a", "main", "main").map { it.content.single().text })
        assertTrue(
          reopened
            .clientStateDatabase()
            .controlDao()
            .gatewayRemovals()
            .isEmpty(),
        )
      }
    }

  @Test
  fun absentGatewayCommitsStagedRemovalAcrossBothDatabasesAndKeepsOtherGateway() =
    runTest {
      val names = databaseNames()
      withDatabases(names, setOf("gateway-a", "gateway-b")) { first ->
        seedGateway(first, "gateway-a", "remove")
        seedGateway(first, "gateway-b", "keep")
        first.stageGatewayRemoval("gateway-a")
      }

      withCleanDatabases(names, setOf("gateway-b")) { reopened ->
        assertTrue(reopened.transcriptCache().loadTranscript("gateway-a", "main", "main").isEmpty())
        assertTrue(reopened.commandOutbox().load("gateway-a").isEmpty())
        assertEquals(listOf("keep"), reopened.transcriptCache().loadTranscript("gateway-b", "main", "main").map { it.content.single().text })
        assertEquals(listOf("keep"), reopened.commandOutbox().load("gateway-b").map { it.text })
      }
    }

  @Test
  fun cachePendingRemovalNeverDeletesNewDurableRowsOnResume() =
    runTest {
      val names = databaseNames()
      withDatabases(names, setOf("gateway-a", "gateway-b")) { first ->
        seedGateway(first, "gateway-a", "remove")
        seedGateway(first, "gateway-b", "keep")
        // Force only the disposable half to fail after the durable state transaction commits.
        first.gatewayCacheDatabase().close()
        first.commitGatewayRemoval("gateway-a")
        assertTrue(first.commandOutbox().load("gateway-a").isEmpty())
        first.enqueue("gateway-a", "new after purge", nowMs = 2)
        // A retry may stage again before restart; it must not downgrade cache-pending into a
        // cancelable marker that could strand the old derived rows.
        first.stageGatewayRemoval("gateway-a")
      }

      withCleanDatabases(names, setOf("gateway-a", "gateway-b")) { reopened ->
        assertTrue(reopened.transcriptCache().loadTranscript("gateway-a", "main", "main").isEmpty())
        assertEquals(listOf("new after purge"), reopened.commandOutbox().load("gateway-a").map { it.text })
        assertEquals(listOf("keep"), reopened.transcriptCache().loadTranscript("gateway-b", "main", "main").map { it.content.single().text })
        assertEquals(listOf("keep"), reopened.commandOutbox().load("gateway-b").map { it.text })
        assertTrue(
          reopened
            .clientStateDatabase()
            .controlDao()
            .gatewayRemovals()
            .isEmpty(),
        )
      }
    }

  @Test
  fun stillRegisteredGatewayCancelsCancelableStagedRemoval() =
    runTest {
      val names = databaseNames()
      withDatabases(names) { first ->
        seedGateway(first, "gateway-a", "keep")
        first.stageGatewayRemoval("gateway-a")
      }

      withCleanDatabases(names) { reopened ->
        assertEquals(listOf("keep"), reopened.transcriptCache().loadTranscript("gateway-a", "main", "main").map { it.content.single().text })
        assertEquals(listOf("keep"), reopened.commandOutbox().load("gateway-a").map { it.text })
      }
    }

  private suspend fun seedGateway(
    databases: AndroidClientDatabases,
    gatewayId: String,
    text: String,
  ) {
    databases.transcriptCache().saveTranscript(
      gatewayId = gatewayId,
      agentId = "main",
      sessionKey = "main",
      messages = listOf(cachedMessage(text)),
    )
    databases.enqueue(gatewayId, text)
  }

  private suspend fun AndroidClientDatabases.enqueue(
    gatewayId: String,
    text: String,
    nowMs: Long = 1,
  ) {
    assertTrue(
      commandOutbox().enqueue(
        gatewayId = gatewayId,
        sessionKey = "main",
        text = text,
        thinkingLevel = "off",
        nowMs = nowMs,
        ownerAgentId = "main",
      ) is ChatOutboxEnqueueResult.Queued,
    )
  }

  private fun cachedMessage(text: String): ChatMessage =
    ChatMessage(
      id = "id-$text",
      role = "user",
      content = listOf(ChatMessageContent(type = "text", text = text)),
      timestampMs = 1,
    )

  private suspend fun addV8AttachmentFixture(
    legacyName: String,
    bytes: ByteArray,
  ) {
    val context = RuntimeEnvironment.getApplication()
    val legacy = LegacyChatDatabase.open(context, legacyName)
    try {
      val dao = legacy.outboxDao()
      legacy.withWriteTransaction {
        dao.insert(
          OutboxCommandEntity(
            id = "media-command",
            gatewayId = "gateway-test",
            sessionKey = "main",
            text = "media",
            thinkingLevel = "off",
            createdAtMs = 100L,
            status = "queued",
            retryCount = 0,
            lastError = null,
            gatedEpoch = null,
            ownerAgentId = "main",
          ),
        )
        dao.insertAdmissionReceipt(ComposerSendAdmissionEntity("media-command", "gateway-test", "main", "main"))
        dao.insertAttachment(
          OutboxAttachmentEntity("media-attachment", "media-command", 0, "image", "image/jpeg", "a.jpg", null, bytes.size.toLong()),
        )
        var offset = 0
        var index = 0
        while (offset < bytes.size) {
          val end = minOf(offset + OUTBOX_ATTACHMENT_CHUNK_BYTES, bytes.size)
          dao.insertChunk(OutboxAttachmentChunkEntity("media-attachment", index, bytes.copyOfRange(offset, end)))
          offset = end
          index += 1
        }
      }
    } finally {
      legacy.close()
    }
  }

  private suspend fun RoomDatabase.userVersion(): Int =
    useReaderConnection { connection ->
      connection.usePrepared("PRAGMA user_version") { statement ->
        check(statement.step())
        statement.getLong(0).toInt()
      }
    }

  private fun open(
    names: DatabaseNames,
    registeredGatewayIds: Set<String> = setOf("gateway-a"),
  ): AndroidClientDatabases =
    AndroidClientDatabases.start(
      RuntimeEnvironment.getApplication(),
      gatewayCacheName = names.cache,
      clientStateName = names.state,
      legacyName = names.legacy,
      registeredGatewayIds = registeredGatewayIds,
    )

  private suspend fun <T> withDatabases(
    names: DatabaseNames,
    registeredGatewayIds: Set<String> = setOf("gateway-a"),
    block: suspend (AndroidClientDatabases) -> T,
  ): T {
    val databases = open(names, registeredGatewayIds)
    return try {
      block(databases)
    } finally {
      databases.close()
    }
  }

  private suspend fun <T> withCleanDatabases(
    names: DatabaseNames,
    registeredGatewayIds: Set<String> = setOf("gateway-a"),
    block: suspend (AndroidClientDatabases) -> T,
  ): T =
    try {
      withDatabases(names, registeredGatewayIds, block)
    } finally {
      delete(names)
    }

  private fun databaseNames(): DatabaseNames {
    val id = UUID.randomUUID().toString()
    return DatabaseNames(
      cache = "gateway-cache-$id.db",
      state = "client-state-$id.db",
      legacy = "chat-transcript-cache-$id.db",
    )
  }

  private fun delete(names: DatabaseNames) {
    val context = RuntimeEnvironment.getApplication()
    context.deleteDatabase(names.cache)
    context.deleteDatabase(names.state)
    context.deleteDatabase(names.legacy)
  }

  private data class DatabaseNames(
    val cache: String,
    val state: String,
    val legacy: String,
  )

  private fun createV2Fixture(path: String) {
    SQLiteDatabase.openOrCreateDatabase(path, null).use { database ->
      val now = System.currentTimeMillis()
      database.execSQL(
        "CREATE TABLE IF NOT EXISTS `cached_sessions` " +
          "(`gatewayId` TEXT NOT NULL, `sessionKey` TEXT NOT NULL, `displayName` TEXT, " +
          "`updatedAtMs` INTEGER, `rowOrder` INTEGER NOT NULL, PRIMARY KEY(`gatewayId`, `sessionKey`))",
      )
      database.execSQL(
        "CREATE TABLE IF NOT EXISTS `cached_messages` " +
          "(`gatewayId` TEXT NOT NULL, `sessionKey` TEXT NOT NULL, `rowOrder` INTEGER NOT NULL, " +
          "`role` TEXT NOT NULL, `textPartsJson` TEXT NOT NULL, `timestampMs` INTEGER, " +
          "`idempotencyKey` TEXT, PRIMARY KEY(`gatewayId`, `sessionKey`, `rowOrder`))",
      )
      database.execSQL(
        "CREATE TABLE IF NOT EXISTS `outbox_commands` " +
          "(`id` TEXT NOT NULL, `gatewayId` TEXT NOT NULL, `sessionKey` TEXT NOT NULL, " +
          "`text` TEXT NOT NULL, `thinkingLevel` TEXT NOT NULL, `createdAtMs` INTEGER NOT NULL, " +
          "`status` TEXT NOT NULL, `retryCount` INTEGER NOT NULL, `lastError` TEXT, PRIMARY KEY(`id`))",
      )
      database.execSQL(
        "INSERT INTO cached_sessions " +
          "(gatewayId, sessionKey, displayName, updatedAtMs, rowOrder) VALUES (?, ?, ?, ?, ?)",
        arrayOf<Any?>("gateway-test", "main", "Cached session", 10L, 0),
      )
      database.execSQL(
        "INSERT INTO cached_messages " +
          "(gatewayId, sessionKey, rowOrder, role, textPartsJson, timestampMs, idempotencyKey) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?)",
        arrayOf<Any?>("gateway-test", "main", 0, "assistant", "[\"legacy transcript\"]", 10L, null),
      )
      listOf(
        LegacyOutboxFixture("pristine", "queued"),
        LegacyOutboxFixture("legacy-queued-error", "queued", lastError = "socket closed after send"),
        LegacyOutboxFixture("interrupted-send", "sending", retryCount = 1),
        LegacyOutboxFixture("already-failed", "failed", retryCount = 3, lastError = "original failure"),
        LegacyOutboxFixture("legacy-command", "queued", text = "/clear"),
        LegacyOutboxFixture("accepted", "accepted"),
        LegacyOutboxFixture("explicit-owner", "queued", sessionKey = "agent:ops:side"),
      ).forEachIndexed { index, fixture -> insertOutbox(database, fixture, now + index) }
      database.version = 2
    }
  }

  private fun insertOutbox(
    database: SQLiteDatabase,
    fixture: LegacyOutboxFixture,
    createdAtMs: Long,
  ) {
    database.execSQL(
      "INSERT INTO outbox_commands " +
        "(id, gatewayId, sessionKey, text, thinkingLevel, createdAtMs, status, retryCount, lastError) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      fixture.run {
        arrayOf<Any?>(id, "gateway-test", sessionKey, text, "off", createdAtMs, status, retryCount, lastError)
      },
    )
  }

  private data class LegacyOutboxFixture(
    val id: String,
    val status: String,
    val retryCount: Int = 0,
    val lastError: String? = null,
    val text: String = id,
    val sessionKey: String = "main",
  )
}
