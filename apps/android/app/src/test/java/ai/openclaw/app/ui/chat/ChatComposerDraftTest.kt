package ai.openclaw.app.ui.chat

import ai.openclaw.app.ChatDraft
import ai.openclaw.app.ChatDraftPlacement
import ai.openclaw.app.SkippedAttachment
import ai.openclaw.app.SkippedAttachmentReason
import ai.openclaw.app.chat.CHAT_COMPOSER_MAX_IMAGE_DECODED_BYTES
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatHumanMention
import ai.openclaw.app.chat.ChatMentionCandidate
import ai.openclaw.app.chat.ChatReplyTarget
import ai.openclaw.app.chat.GatewayDefaultAgentOwner
import ai.openclaw.app.chat.SessionEditorAttachment
import ai.openclaw.app.chat.VoiceNoteRecorderState
import ai.openclaw.app.chat.parseAsyncQuestions
import ai.openclaw.app.chat.resolveChatComposerOwner
import ai.openclaw.app.chat.resolveChatComposerRoutingOwner
import ai.openclaw.app.claimChatDraftForOwner
import androidx.compose.runtime.saveable.SaverScope
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class ChatComposerDraftTest {
  @Test
  fun dictationAppendsToTheCurrentDraftWithoutEatingSpacing() {
    assertEquals("hello world", appendChatDictationTranscript("hello", " world "))
    assertEquals("hello world", appendChatDictationTranscript("hello ", " world "))
    assertEquals("hello", appendChatDictationTranscript("hello", "   "))
  }

  @Test
  fun dictationFillsAnEmptyDraft() {
    assertEquals("hello world", appendChatDictationTranscript("", " hello world "))
  }

  @Test
  fun textDraftsRemainKeyedToTheirComposerOwner() {
    val store = ChatComposerTextDraftStore()
    val first = ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "main", sessionKey = "agent:main:first")
    val second = ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "main", sessionKey = "agent:main:second")

    store[first] = "first draft"
    store[second] = "second draft"

    assertEquals("first draft", store[first])
    assertEquals("second draft", store[second])
  }

  @Test
  fun pendingPickerImportBlocksOnlyItsComposerAndCancellationRestoresSend() {
    val owner = ChatComposerOwner("gateway", "main", "agent:main:first")
    val sibling = owner.copy(sessionKey = "agent:main:second")
    val state = ChatComposerStateStore()
    state.textDrafts[owner] = "Caption waiting for a picked file"
    state.textDrafts[sibling] = "Independent caption"
    val authorization = requireNotNull(state.beginMediaAcquisition(owner))
    val importId = requireNotNull(state.beginMediaImport(owner, authorization, "agent:main:first"))
    val secondAuthorization = requireNotNull(state.beginMediaAcquisition(owner))
    val secondImportId = requireNotNull(state.beginMediaImport(owner, secondAuthorization, "agent:main:first"))

    assertEquals(ChatComposerSendStartResult.Unavailable, state.beginSend(owner).result)
    assertEquals("Caption waiting for a picked file", state.textDrafts[owner])
    val independent = requireNotNull(state.beginSend(sibling).request)
    assertEquals("Independent caption", independent.message)
    state.completeSend(independent, accepted = false)

    state.cancelMediaImport(importId)
    assertEquals(ChatComposerSendStartResult.Unavailable, state.beginSend(owner).result)
    state.cancelMediaImport(secondImportId)
    val afterCancel = requireNotNull(state.beginSend(owner).request)
    assertEquals("Caption waiting for a picked file", afterCancel.message)
    assertTrue(afterCancel.attachments.isEmpty())
  }

  @Test
  fun sendPayloadReadsCurrentOwnerStoresAfterEditsAndRemovals() {
    val owner = ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "main", sessionKey = "agent:main:first")
    val state = ChatComposerStateStore()
    val removed = PendingAttachment("removed", "removed.jpg", "image/jpeg", "YQ==")
    val retained = PendingAttachment("retained", "retained.jpg", "image/jpeg", "Yg==")
    state.textDrafts[owner] = "old text"
    state.addAttachments(owner, listOf(removed))

    state.textDrafts[owner] = "  edited text  "
    state.removeAttachments(owner, setOf(removed.id))
    state.addAttachments(owner, listOf(retained))

    val request = requireNotNull(state.beginSend(owner).request)

    assertEquals("edited text", request.message)
    assertEquals(listOf(retained), request.attachments)

    state.completeSend(request, accepted = false)
    assertEquals("  edited text  ", state.textDrafts[owner])
    assertEquals(listOf(retained), state.attachments.value[owner])
  }

  @Test
  fun mentionKeepsTheChosenPersonThroughRestoreSendAndRefusal() {
    val owner = ChatComposerOwner("gateway", "main", "main")
    var saved = arrayListOf<String>()
    val state = ChatComposerStateStore(onDraftSnapshotChanged = { saved = it })
    state.textDrafts[owner] = "  Ask @Sa"
    state.textDrafts.mention(owner, ChatMentionCandidate("sam-2", "Sam"))
    assertEquals("  Ask @Sam ", state.textDrafts[owner])

    val restored = ChatComposerStateStore(chatComposerTextDraftsFromSnapshot(saved), onDraftSnapshotChanged = { saved = it })
    val request = requireNotNull(restored.beginSend(owner).request)
    assertEquals("Ask @Sam", request.message)
    assertEquals(listOf(ChatHumanMention("sam-2", 4, 8)), request.mentions)

    val interrupted = ChatComposerStateStore(chatComposerTextDraftsFromSnapshot(saved))
    interrupted.resolveRecoveredSend(request.commandId, owner, admitted = false)
    for (refused in listOf(restored.also { it.completeSend(request, accepted = false) }, interrupted)) {
      assertEquals(listOf(ChatHumanMention("sam-2", 6, 10)), refused.textDrafts.mentions(owner))
    }

    val quoting = ChatComposerStateStore()
    quoting.textDrafts[owner] = "Ask @Sa"
    quoting.textDrafts.mention(owner, ChatMentionCandidate("sam-2", "Sam"))
    quoting.replies[owner] = ChatReplyTarget("OpenClaw", "The passage", "entry", excerpt = true)
    val quoted = requireNotNull(quoting.beginSend(owner).request)
    assertEquals(listOf("@Sam"), quoted.mentions.map { quoted.message.substring(it.start, it.end) })
  }

  @Test
  fun replyStaysWithTheDraftUntilItsTextIsAccepted() {
    val owner = ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "main", sessionKey = "agent:main:first")
    val passage = ChatReplyTarget("OpenClaw", "The passage", "entry", excerpt = true)
    var saved: String? = null
    val state = ChatComposerStateStore(replies = ChatReplyDrafts { saved = it })
    state.textDrafts[owner] = "Why?"
    state.replies[owner] = passage

    val refused = requireNotNull(state.beginSend(owner).request)
    assertEquals("> **OpenClaw:**\n> The passage\n\nWhy?", refused.message)
    state.completeSend(refused, accepted = false)
    state.acknowledgeSendAdmission(owner, refused.commandId)
    assertEquals("Why?", state.textDrafts[owner])

    val lease = requireNotNull(state.beginMediaAcquisition(owner))
    val note = requireNotNull(state.beginVoiceNoteSend(owner, lease, PendingAttachment("note", "note.m4a", "audio/mp4", "YQ==")))
    assertNull(note.reply)
    state.completeSend(note, accepted = true)
    state.acknowledgeSendAdmission(owner, note.commandId)
    assertEquals(passage, ChatReplyDrafts(saved)[owner])

    state.textDrafts[owner] = "/status"
    val command = requireNotNull(state.beginSend(owner).request)
    assertEquals("/status", command.message)
    state.completeSend(command, accepted = true)
    state.acknowledgeSendAdmission(owner, command.commandId)
    assertEquals(passage, state.replies[owner])

    state.textDrafts[owner] = "Why?"
    state.completeSend(requireNotNull(state.beginSend(owner).request), accepted = true)
    assertNull(state.replies[owner])
    assertNull(saved)
  }

  @Test
  fun lateForkPreservesTheEntireDraftAlreadyStartedInTheChild() {
    val child = ChatComposerOwner("gateway", "main", "child")
    val image = PendingAttachment("mine", "mine.jpg", "image/jpeg", "YQ==")
    for (textOnly in listOf(true, false)) {
      val state = ChatComposerStateStore()
      if (textOnly) state.textDrafts[child] = "new caption" else state.addAttachments(child, listOf(image))
      state.seedForkDraft(child, "forked prompt", emptyList())
      assertEquals(if (textOnly) "new caption" else "", state.textDrafts[child])
      assertEquals(if (textOnly) emptyList() else listOf(image), state.attachments.value[child].orEmpty())
    }
  }

  @Test
  fun restoredAttachmentsReplaceTheCurrentComposerSet() {
    val owner = ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "main", sessionKey = "agent:main:first")
    val state = ChatComposerStateStore()
    val existing = PendingAttachment("existing", "existing.jpg", "image/jpeg", "YQ==")
    val guard = state.textDrafts.captureForRestore(owner)
    state.addAttachments(owner, listOf(existing))

    state.restoreSessionEditor(guard, "", listOf(SessionEditorAttachment("application/pdf", "Yg==", "report.pdf")))

    val restored = requireNotNull(state.attachments.value[owner]).single()
    assertEquals("application/pdf", restored.mimeType)
    assertEquals("report.pdf", restored.fileName)
    assertEquals("Yg==", restored.base64)
  }

  @Test
  fun restoredDocumentsShareTheMessageLimitAndReportAnAttachmentOmission() {
    val owner = ChatComposerOwner("gateway", "main", "child")
    val state = ChatComposerStateStore()
    val encoder = java.util.Base64.getEncoder()

    fun pdf(mib: Int) = SessionEditorAttachment("application/pdf", encoder.encodeToString(ByteArray(mib * 1024 * 1024)), "$mib.pdf")

    state.seedForkDraft(owner, "Review", listOf(pdf(6), pdf(3)))

    val restored = requireNotNull(state.attachments.value[owner]).single()
    assertEquals("6.pdf", restored.fileName)
    assertEquals(setOf(ChatComposerAttachmentNotice.Attachment), state.attachmentNotices.value[owner])
  }

  @Test
  fun textDraftSnapshotRestoresEveryOwnerAfterProcessRecreation() {
    var saved = arrayListOf<String>()
    val first = ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "main", sessionKey = "agent:main:first")
    val second = ChatComposerOwner(gatewayStableId = "gateway-b", agentId = "work", sessionKey = "agent:work:second")
    val store = ChatComposerTextDraftStore(onSnapshotChanged = { saved = it })
    store[first] = "first draft"
    store[second] = "second draft"

    val restored = ChatComposerTextDraftStore(initial = chatComposerTextDraftsFromSnapshot(saved))

    assertEquals("first draft", restored[first])
    assertEquals("second draft", restored[second])

    // The notice belongs to words that came back untouched, not to what the person writes next.
    assertTrue(restored.isRestored(first))
    restored[first] = "first draft, edited"
    assertFalse(restored.isRestored(first))
    assertTrue(restored.isRestored(second))
  }

  @Test
  fun identicalTextRefreshesRecencyBeforeEvictionAndCheckpointing() {
    val snapshots = mutableListOf<List<String>>()
    val store = ChatComposerTextDraftStore(onSnapshotChanged = snapshots::add)
    val owners = (0..CHAT_COMPOSER_MAX_DRAFT_OWNERS).map { ChatComposerOwner("gateway", "main", "session-$it") }
    owners.dropLast(1).forEachIndexed { index, owner -> store[owner] = "draft-$index" }

    store[owners.first()] = "draft-0"

    val refreshedOrder = (1 until CHAT_COMPOSER_MAX_DRAFT_OWNERS).toList() + 0
    assertEquals(
      refreshedOrder.flatMap { listOf("draft", "1", "gateway", "main", "session-$it", "1", "", "draft-$it") },
      snapshots.last(),
    )
    assertEquals(CHAT_COMPOSER_MAX_DRAFT_OWNERS + 1, snapshots.size)

    val newest = owners.lastIndex
    store[owners.last()] = "draft-$newest"

    assertEquals("", store[owners[1]])
    assertEquals("draft-0", store[owners.first()])
    val retainedOrder = (2 until CHAT_COMPOSER_MAX_DRAFT_OWNERS).toList() + listOf(0, newest)
    assertEquals(
      retainedOrder.flatMap { listOf("draft", "1", "gateway", "main", "session-$it", "1", "", "draft-$it") },
      snapshots.last(),
    )
    assertEquals(CHAT_COMPOSER_MAX_DRAFT_OWNERS + 2, snapshots.size)
  }

  @Test
  fun rejectedAdmissionRestoresBeyondCapacityWithoutEvictingOtherDrafts() {
    val snapshots = mutableListOf<List<String>>()
    val store = ChatComposerTextDraftStore(onSnapshotChanged = snapshots::add)
    val owners = (0..CHAT_COMPOSER_MAX_DRAFT_OWNERS).map { ChatComposerOwner("gateway", "main", "session-$it") }
    store[owners.first()] = "draft-0"
    assertTrue(store.beginAdmission("command", owners.first(), "draft-0"))
    assertEquals(listOf("pending-send", "1", "gateway", "main", "session-0", "1", "command", "draft-0"), snapshots.last())
    owners.drop(1).forEachIndexed { index, owner -> store[owner] = "draft-${index + 1}" }
    val priorSnapshots = snapshots.size

    store.resolveAdmission("command", admitted = false)

    owners.forEachIndexed { index, owner -> assertEquals("draft-$index", store[owner]) }
    val restoredOrder = (1..CHAT_COMPOSER_MAX_DRAFT_OWNERS).toList() + 0
    assertEquals(
      restoredOrder.flatMap { listOf("draft", "1", "gateway", "main", "session-$it", "1", "", "draft-$it") },
      snapshots.last(),
    )
    assertEquals(priorSnapshots + 1, snapshots.size)
  }

  @Test
  fun processRecreationHidesPendingDraftUntilOutboxReconciliation() {
    var saved = arrayListOf<String>()
    val owner = ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "main", sessionKey = "agent:main:device")
    val store = ChatComposerTextDraftStore(onSnapshotChanged = { saved = it })
    store[owner] = "send once"
    store.beginAdmission(commandId = "command-a", owner = owner, inputSnapshot = "send once")

    val restored = ChatComposerTextDraftStore(initial = chatComposerTextDraftsFromSnapshot(saved))

    assertEquals("", restored[owner])
    assertEquals(listOf("command-a"), restored.pendingAdmissions().map { it.commandId })
    restored.resolveAdmission("command-a", admitted = false)
    assertEquals("send once", restored[owner])
  }

  @Test
  fun oversizedPendingDraftIsNotHiddenWithoutACompleteCrashCheckpoint() {
    val owner = ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "main", sessionKey = "agent:main:device")
    val oversized = "x".repeat(CHAT_COMPOSER_MAX_SEND_CHARS + 1)
    val store = ChatComposerTextDraftStore()
    store[owner] = oversized

    assertFalse(store.beginAdmission(commandId = "command-a", owner = owner, inputSnapshot = oversized))

    assertEquals(oversized, store[owner])
    assertTrue(store.pendingAdmissions().isEmpty())
  }

  @Test
  fun pendingDraftBudgetIncludesOtherOwnersAdmissions() {
    val first = ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "main", sessionKey = "agent:main:first")
    val second = ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "main", sessionKey = "agent:main:second")
    val third = ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "main", sessionKey = "agent:main:third")
    val fourth = ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "main", sessionKey = "agent:main:fourth")
    val store = ChatComposerTextDraftStore()
    store[first] = "a".repeat(CHAT_COMPOSER_MAX_SEND_CHARS)
    store[second] = "b".repeat(CHAT_COMPOSER_MAX_SEND_CHARS)
    store[third] = "c".repeat(CHAT_COMPOSER_MAX_SEND_CHARS)
    store[fourth] = "d".repeat(10_000)

    assertTrue(store.beginAdmission(commandId = "command-a", owner = first, inputSnapshot = store[first]))
    assertTrue(store.beginAdmission(commandId = "command-b", owner = second, inputSnapshot = store[second]))
    assertTrue(store.beginAdmission(commandId = "command-c", owner = third, inputSnapshot = store[third]))
    assertFalse(store.beginAdmission(commandId = "command-d", owner = fourth, inputSnapshot = store[fourth]))

    assertEquals("", store[first])
    assertEquals("", store[second])
    assertEquals("", store[third])
    assertEquals("d".repeat(10_000), store[fourth])
    assertEquals(
      listOf("command-a", "command-b", "command-c"),
      store.pendingAdmissions().map(PendingChatComposerSend::commandId),
    )
  }

  @Test
  fun restoredPendingAdmissionMigratesWithoutAVisibleDraft() {
    var saved = arrayListOf<String>()
    val alias = ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "main", sessionKey = "main")
    val canonical = ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "main", sessionKey = "agent:main:device")
    val store = ChatComposerTextDraftStore(onSnapshotChanged = { saved = it })
    store[alias] = "send once"
    store.beginAdmission(commandId = "command-a", owner = alias, inputSnapshot = "send once")
    val restored = ChatComposerTextDraftStore(initial = chatComposerTextDraftsFromSnapshot(saved))

    assertEquals("", restored[alias])
    assertEquals(setOf(alias), restored.migrateMatching(canonical) { shouldMigrateComposerDraft(it, canonical, canonical.sessionKey) })
    assertEquals(canonical, restored.pendingAdmissions().single().owner)

    restored.resolveAdmission("command-a", admitted = false)
    assertEquals("", restored[alias])
    assertEquals("send once", restored[canonical])
  }

  @Test
  fun acceptedAliasAdmissionKeepsTheCanonicalDraftMergedBeforeResolution() {
    var saved = arrayListOf<String>()
    val alias = ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "main", sessionKey = "main")
    val canonical = ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "main", sessionKey = "agent:main:device")
    val store = ChatComposerTextDraftStore(onSnapshotChanged = { saved = it })
    store[alias] = "already sent"
    store[canonical] = "keep editing"
    store.beginAdmission(commandId = "command-a", owner = alias, inputSnapshot = "already sent")
    store.migrate(alias, canonical)

    val restored = ChatComposerTextDraftStore(initial = chatComposerTextDraftsFromSnapshot(saved))
    assertEquals("keep editing", restored[canonical])
    restored.resolveAdmission("command-a", admitted = true)

    assertEquals("keep editing", restored[canonical])
  }

  @Test
  fun rejectedAliasAdmissionRestoresSentTextAfterTheCanonicalDraft() {
    var saved = arrayListOf<String>()
    val alias = ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "main", sessionKey = "main")
    val canonical = ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "main", sessionKey = "agent:main:device")
    val store = ChatComposerTextDraftStore(onSnapshotChanged = { saved = it })
    store[alias] = "retry me"
    store[canonical] = "keep editing"
    store.beginAdmission(commandId = "command-a", owner = alias, inputSnapshot = "retry me")
    store.migrate(alias, canonical)

    val restored = ChatComposerTextDraftStore(initial = chatComposerTextDraftsFromSnapshot(saved))
    restored.resolveAdmission("command-a", admitted = false)

    assertEquals("retry me\n\nkeep editing", restored[canonical])
  }

  @Test
  fun removingGatewayDraftsAlsoRemovesItsPendingAdmission() {
    val removed = ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "main", sessionKey = "main")
    val retained = ChatComposerOwner(gatewayStableId = "gateway-b", agentId = "main", sessionKey = "main")
    val store = ChatComposerTextDraftStore()
    store[removed] = "private a"
    store[retained] = "private b"
    store.beginAdmission(commandId = "command-a", owner = removed, inputSnapshot = "private a")

    store.removeOwners { it.gatewayStableId == "gateway-a" }

    assertEquals("", store[removed])
    assertEquals("private b", store[retained])
    assertTrue(store.pendingAdmissions().isEmpty())
  }

  @Test
  fun durablePendingSendStaysHiddenAndLaterEditsSurviveReconciliation() {
    var saved = arrayListOf<String>()
    val owner = ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "main", sessionKey = "agent:main:device")
    val store = ChatComposerTextDraftStore(onSnapshotChanged = { saved = it })
    store[owner] = "send once"
    store.beginAdmission(commandId = "command-a", owner = owner, inputSnapshot = "send once")
    assertEquals("", store[owner])
    store[owner] = "new draft"

    val restored = ChatComposerTextDraftStore(initial = chatComposerTextDraftsFromSnapshot(saved))
    assertEquals("new draft", restored[owner])

    restored.resolveAdmission("command-a", admitted = true)
    assertEquals("new draft", restored[owner])
    assertTrue(restored.pendingAdmissions().isEmpty())
  }

  @Test
  fun identicallyRetypedDraftSurvivesAcceptedAdmission() {
    val owner = ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "main", sessionKey = "agent:main:device")
    val store = ChatComposerTextDraftStore()
    store[owner] = "send once"
    store.beginAdmission(commandId = "command-a", owner = owner, inputSnapshot = "send once")
    store[owner] = "send once"

    store.resolveAdmission("command-a", admitted = true)

    assertEquals("send once", store[owner])
  }

  @Test
  fun rejectedPendingSendRestoresOriginalBeforePostAdmissionEdits() {
    val owner = ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "main", sessionKey = "main")
    val store = ChatComposerTextDraftStore()
    store[owner] = "send once"
    store.beginAdmission(commandId = "command-a", owner = owner, inputSnapshot = "send once")
    store[owner] = "new draft"

    store.resolveAdmission("command-a", admitted = false)

    assertEquals("send once\n\nnew draft", store[owner])
  }

  @Test
  fun pendingReplyDraftClaimsTheCanonicalMainAliasOwner() {
    val alias = ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "main", sessionKey = "main")
    val canonical = ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "main", sessionKey = "agent:main:device")
    val draft = ChatDraft(text = "reply", placement = ChatDraftPlacement.AfterExisting, owner = alias)

    val claimed = claimChatDraftForOwner(draft, canonical, canonical.sessionKey)

    assertEquals(canonical, claimed?.owner)
    assertEquals("reply", claimed?.text)
  }

  @Test
  fun textDraftStoreEvictsTheOldestOwnerAndBoundsProcessCheckpoint() {
    var saved = arrayListOf<String>()
    val store = ChatComposerTextDraftStore(onSnapshotChanged = { saved = it })
    val owners =
      (0..CHAT_COMPOSER_MAX_DRAFT_OWNERS).map { index ->
        ChatComposerOwner(
          gatewayStableId = "gateway-a",
          agentId = "main",
          sessionKey = "agent:main:$index",
        )
      }

    val longDraft = "x".repeat(40_000)
    owners.forEach { owner -> store[owner] = longDraft }

    assertEquals("", store[owners.first()])
    owners.drop(1).forEach { owner -> assertEquals(longDraft, store[owner]) }
    assertTrue(saved.sumOf(String::length) <= CHAT_COMPOSER_DRAFT_SNAPSHOT_MAX_CHARS)
    assertEquals(longDraft, ChatComposerTextDraftStore(initial = chatComposerTextDraftsFromSnapshot(saved))[owners.last()])
  }

  @Test
  fun mainAliasDraftMovesToCanonicalMainOwner() {
    val store = ChatComposerTextDraftStore()
    val alias = ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "main", sessionKey = "main")
    val canonical = ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "main", sessionKey = "agent:main:device")
    store[alias] = "typed while connecting"

    assertTrue(shouldMigrateComposerDraft(alias, canonical, canonical.sessionKey))
    store.migrate(from = alias, to = canonical)

    assertEquals("", store[alias])
    assertEquals("typed while connecting", store[canonical])
  }

  @Test
  fun mainAliasDraftDoesNotCrossGatewayOrAgent() {
    val alias = ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "main", sessionKey = "main")

    assertFalse(
      shouldMigrateComposerDraft(
        alias,
        ChatComposerOwner(gatewayStableId = "gateway-b", agentId = "main", sessionKey = "agent:main:device"),
        "agent:main:device",
      ),
    )
    assertFalse(
      shouldMigrateComposerDraft(
        alias,
        ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "other", sessionKey = "agent:other:device"),
        "agent:other:device",
      ),
    )
  }

  @Test
  fun mainAliasMigrationPreservesAnExistingCanonicalDraft() {
    val store = ChatComposerTextDraftStore()
    val alias = ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "main", sessionKey = "main")
    val canonical = ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "main", sessionKey = "agent:main:device")
    store[alias] = "typed while connecting"
    store[canonical] = "saved canonical draft"

    store.migrate(from = alias, to = canonical)

    assertEquals("saved canonical draft\n\ntyped while connecting", store[canonical])
  }

  @Test
  fun aliasResolutionPreservesEveryActiveSendAndPendingAcknowledgement() {
    val alias = ChatComposerOwner("gateway-a", "main", "main")
    val provisional = ChatComposerOwner("gateway-a", "main", "main", routingVerified = false)
    val canonical = ChatComposerOwner("gateway-a", "main", "agent:main:device")
    val state = ChatComposerStateStore()
    state.textDrafts[alias] = "manual send"
    val manualRequest = requireNotNull(state.beginSend(alias).request)
    state.completeSend(manualRequest, accepted = true)
    val trackedSendId = requireNotNull(state.tryBeginTrackedSend(provisional))
    state.textDrafts[canonical] = "second manual send"
    val activeManualRequest = requireNotNull(state.beginSend(canonical).request)

    state.resolveAliases(canonical, canonical.sessionKey)

    assertEquals(
      ChatComposerSendState(
        activeOperationIds = setOf(trackedSendId, activeManualRequest.commandId),
        pendingAdmissionIds = setOf(manualRequest.commandId),
      ),
      state.sendStates.value[canonical],
    )
    state.acknowledgeSendAdmission(canonical, manualRequest.commandId)
    assertEquals(
      ChatComposerSendState(activeOperationIds = setOf(trackedSendId, activeManualRequest.commandId)),
      state.sendStates.value[canonical],
    )
    assertNull(state.tryBeginTrackedSend(canonical))

    state.finishTrackedSend(trackedSendId)
    assertEquals(
      ChatComposerSendState(activeOperationIds = setOf(activeManualRequest.commandId)),
      state.sendStates.value[canonical],
    )
    state.completeSend(activeManualRequest, accepted = true)
    assertEquals(
      ChatComposerSendState(pendingAdmissionIds = setOf(activeManualRequest.commandId)),
      state.sendStates.value[canonical],
    )
    state.acknowledgeSendAdmission(canonical, activeManualRequest.commandId)
    assertNotNull(state.tryBeginTrackedSend(canonical))
  }

  @Test
  fun gatewayBoundProvisionalDraftMovesToItsVerifiedOwner() {
    val store = ChatComposerTextDraftStore()
    val provisional =
      ChatComposerOwner(
        gatewayStableId = "gateway-a",
        agentId = "main",
        sessionKey = "main",
        routingVerified = false,
      )
    val verified = ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "work", sessionKey = "agent:work:device")
    store[provisional] = "typed before gateway hello"

    assertTrue(shouldMigrateComposerDraft(provisional, verified, verified.sessionKey))
    store.migrate(provisional, verified)

    assertEquals("", store[provisional])
    assertEquals("typed before gateway hello", store[verified])
  }

  @Test
  fun provisionalOwnerCheckpointSurvivesRecreation() {
    val provisional =
      ChatComposerOwner(
        gatewayStableId = null,
        agentId = "main",
        sessionKey = "main",
        routingVerified = false,
      )

    val restored = chatComposerOwnerFromCheckpointValues(provisional.toCheckpointValues())

    assertEquals(provisional, restored)
  }

  @Test
  fun ownerlessProvisionalDraftMovesWhenAGatewayIsSelected() {
    val unresolvedGateway =
      ChatComposerOwner(
        gatewayStableId = null,
        agentId = "main",
        sessionKey = "custom",
      )
    val resolvedGateway = unresolvedGateway.copy(gatewayStableId = "gateway-a", routingVerified = true)

    assertTrue(shouldMigrateComposerDraft(unresolvedGateway, resolvedGateway, "agent:main:device"))
  }

  @Test
  fun ownerlessProvisionalDraftWaitsForVerifiedGatewayRouting() {
    val unresolvedGateway =
      ChatComposerOwner(
        gatewayStableId = null,
        agentId = "main",
        sessionKey = "custom",
      )
    val selectedGateway = unresolvedGateway.copy(gatewayStableId = "gateway-a", agentId = "other")

    assertFalse(shouldMigrateComposerDraft(unresolvedGateway, selectedGateway, "agent:other:device"))
  }

  @Test
  fun verifiedOwnerlessDraftDoesNotCrossAgentsWhenAGatewayIsSelected() {
    val captured =
      ChatComposerOwner(
        gatewayStableId = null,
        agentId = "agent-a",
        sessionKey = "custom",
        routingVerified = true,
      )
    val current = captured.copy(gatewayStableId = "gateway-a", agentId = "agent-b")

    assertFalse(shouldMigrateComposerDraft(captured, current, "agent:agent-b:device"))
  }

  @Test
  fun verifiedDraftDoesNotMoveWhenTheDefaultOwnerChanges() {
    val first = ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "first", sessionKey = "custom")
    val second = ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "second", sessionKey = "custom")

    assertFalse(shouldMigrateComposerDraft(first, second, "agent:second:device"))
  }

  @Test
  fun assistantPromptFollowsExistingComposerText() {
    val draft = ChatDraft(text = "Check the links", placement = ChatDraftPlacement.AfterExisting)

    assertEquals("existing text\n\nCheck the links", mergeChatDraft(draft, "existing text"))
  }

  @Test
  fun guardedReplacementPreservesComposerEditsMadeWhileActionWasInFlight() {
    val owner = ChatComposerOwner("gateway", "main", "first")
    val state = ChatComposerStateStore()
    state.textDrafts[owner] = "before"
    val guard = state.textDrafts.captureForRestore(owner)
    state.textDrafts[owner] = "typed while waiting"
    state.restoreSessionEditor(guard, "rewound text", emptyList())
    assertEquals("typed while waiting", state.textDrafts[owner])
  }

  @Test
  fun rewindReplacementCanIntentionallyClearTheComposer() {
    val owner = ChatComposerOwner("gateway", "main", "first")
    val state = ChatComposerStateStore()
    state.textDrafts[owner] = "before"
    val guard = state.textDrafts.captureForRestore(owner)
    state.textDrafts[owner.copy(sessionKey = "second")] = "another draft"
    state.textDrafts[owner] = "before"
    state.restoreSessionEditor(guard, null, emptyList())
    assertEquals("", state.textDrafts[owner])
  }

  @Test
  fun replyDraftCanOnlyMergeIntoItsOriginatingOwner() {
    val owner = ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "agent-a", sessionKey = "session-a")
    val draft = ChatDraft(text = "quoted", placement = ChatDraftPlacement.AfterExisting, owner = owner)

    assertEquals(
      null,
      mergeChatDraft(draft = draft, currentInput = "wrong", currentOwner = owner.copy(sessionKey = "session-b")),
    )
    assertEquals(
      "reply\n\nquoted",
      mergeChatDraft(draft = draft, currentInput = "reply", currentOwner = owner),
    )
  }

  @Test
  fun sharedTextPreservesExistingComposerText() {
    assertEquals(
      "existing draft\n\nshared link",
      mergeSharedChatText(sharedText = "shared link", currentInput = "existing draft"),
    )
  }

  @Test
  fun tappedAnswersNameTheirQuestionOnce() {
    val first = addAnswer("Only today", "Which\nbutton?", "Stop")
    assertEquals("Only today\n\n> Which button?\n\nStop", first)
    val second = addAnswer(first!!, "Which\nbutton?", "Start")
    assertEquals("$first\n\nStart", second)
    assertEquals("$second\n\n> When?\n\nFriday", addAnswer(second!!, "When?", "Friday"))
  }

  @Test
  fun tappedAnswersKeepDistinctHeadingsAfterFlatteningAndNumbering() {
    val delivery = """{"questions":[{"title":"Which\nregion?"},{"title":"Which region?"},{"title":"1. Which region?"}]}"""
    val questions = parseAsyncQuestions(Json.parseToJsonElement(delivery).jsonObject)
    val draft = questions.fold("") { text, question -> addAnswer(text, question.title, "East")!! }
    assertEquals("> 1. 1. Which region?\n\nEast\n\n> 2. Which region?\n\nEast\n\n> 1. Which region?\n\nEast", draft)
  }

  @Test
  fun tappedAnswersStayUnderTheirOwnQuestionWhenLongTitlesDifferInTheMiddle() {
    val (staging, production) = listOf("staging", "production").map { "a".repeat(1_500) + it + "z".repeat(1_500) }
    assertEquals("> $staging\n\nYes\n\n> $production\n\nNo", addAnswer(addAnswer("", staging, "Yes")!!, production, "No"))
    assertEquals("> $production\n\nNo\n\n> $staging\n\nYes", addAnswer(addAnswer("", production, "No")!!, staging, "Yes"))
  }

  @Test
  fun tappedAnswerThatNoLongerFitsIsNotAdded() {
    val added = "\n\n> Where?\n\nYes".length
    assertEquals(CHAT_COMPOSER_MAX_SEND_CHARS, addAnswer("d".repeat(CHAT_COMPOSER_MAX_SEND_CHARS - added), "Where?", "Yes")?.length)
    assertNull(addAnswer("d".repeat(CHAT_COMPOSER_MAX_SEND_CHARS - added + 1), "Where?", "Yes"))
  }

  @Test
  fun tappedAnswerLeavesCommandsAndOtherRepliesAlone() {
    val question = ChatReplyTarget("main", "Where?", "ask-1")
    assertTrue(canAddAnswer("", null, "ask-1"))
    assertTrue(canAddAnswer("Only today", question, "ask-1"))
    assertFalse(canAddAnswer("/new", null, "ask-1"))
    assertFalse(canAddAnswer(" /new", question, "ask-1"))
    assertFalse(canAddAnswer("", question, "ask-2"))
    assertFalse(canAddAnswer("", question.copy(excerpt = true), "ask-1"))
  }

  @Test
  fun queuedSharedTextPreservesArrivalOrder() {
    val first = mergeSharedChatText(sharedText = "first", currentInput = "")

    assertEquals("first\n\nsecond", mergeSharedChatText(sharedText = "second", currentInput = first))
  }

  @Test
  fun imageOnlyShareLeavesExistingComposerTextUntouched() {
    assertEquals(
      "existing draft",
      mergeSharedChatText(sharedText = null, currentInput = "existing draft"),
    )
  }

  @Test
  fun sharedAttachmentsMergeWithAnInFlightPickerImportAtTheComposerOwner() {
    val owner = ChatComposerOwner("gateway", "main", "agent:main:device")
    val state = ChatComposerStateStore()
    val existing = pendingAttachment("existing")
    val picker = pendingAttachment("picker")
    val shared = pendingAttachment("shared")
    state.addAttachments(owner, listOf(existing))
    val authorization = requireNotNull(state.beginMediaAcquisition(owner))
    val importId = requireNotNull(state.beginMediaImport(owner, authorization, owner.sessionKey))

    state.addAttachments(owner, listOf(shared))
    state.completeMediaImport(importId, listOf(picker), failedCount = 0)

    assertEquals(listOf(existing, shared, picker), state.attachments.value[owner])
    assertFalse(state.hasPendingImport(owner))
  }

  @Test
  fun voiceNoteLeavesAloneAndWaitsInTheDraftOnlyWhenRefused() {
    val owner = ChatComposerOwner("gateway", "main", "agent:main:device")
    val state = ChatComposerStateStore()
    val photo = pendingAttachment("photo")
    val recording = pendingAttachment("recording").copy(mimeType = "audio/mp4", durationMs = 12_000)
    state.textDrafts[owner] = "Use this cover."
    state.addAttachments(owner, listOf(photo))

    fun send() = requireNotNull(state.beginVoiceNoteSend(owner, requireNotNull(state.beginMediaAcquisition(owner)), recording))

    val accepted = send()
    assertEquals("" to listOf(recording), accepted.message to accepted.attachments)
    state.completeSend(accepted, accepted = true)
    state.acknowledgeSendAdmission(owner, accepted.commandId)
    assertEquals("Use this cover.", state.textDrafts[owner])
    assertEquals(listOf(photo), state.attachments.value[owner])

    state.completeSend(send(), accepted = false)
    assertEquals("Use this cover.", state.textDrafts[owner])
    assertEquals(listOf(photo, recording), state.attachments.value[owner])
  }

  @Test
  fun retryAndRemoveTouchOnlyTheirOwnFileWhileOthersKeepOrder() {
    val owner = ChatComposerOwner("gateway", "main", "agent:main:device")
    val state = ChatComposerStateStore()
    state.textDrafts[owner] = "Check these together."
    val released = mutableListOf<String>()
    val waiting =
      listOf("cover", "notes", "outline").map { id ->
        pendingAttachment(id).copy(base64 = "", preparation = AttachmentPreparation.Preparing) to
          ChatAttachmentSource(release = { released += id }) { pendingAttachment(id) }
      }

    fun states() =
      state.attachments.value[owner]
        .orEmpty()
        .map { it.id to it.preparation }

    assertEquals(listOf("cover", "notes", "outline"), state.stageImport(state.beginImport(owner), waiting, 0, 0, 0))
    state.completePreparation("outline", pendingAttachment("outline"))
    state.failPreparation("cover")
    state.removeAttachments(owner, setOf("notes"))
    state.completePreparation("notes", pendingAttachment("notes"))

    assertEquals(listOf("cover" to AttachmentPreparation.Failed, "outline" to AttachmentPreparation.Ready), states())
    assertEquals("Only finished or removed files let go of their original", listOf("outline", "notes"), released)
    assertFalse("A failed file is not still being prepared", state.hasPendingImport(owner))
    assertEquals(ChatComposerSendStartResult.Unavailable, state.beginSend(owner).result)

    assertEquals(waiting.first().second, state.retryPreparation("cover"))
    assertTrue(state.hasPendingImport(owner))
    state.completePreparation("cover", pendingAttachment("cover"))

    assertEquals(listOf("cover" to AttachmentPreparation.Ready, "outline" to AttachmentPreparation.Ready), states())
    assertEquals("Check these together.", state.beginSend(owner).request?.message)
  }

  @Test
  fun shareNamesEveryFileLeftOutAndKeepsTheRest() {
    val owner = ChatComposerOwner("gateway", "main", "main")
    val state = ChatComposerStateStore()
    state.addAttachments(owner, (1..CHAT_COMPOSER_MAX_ATTACHMENTS - 3).map { pendingAttachment("existing-$it") })
    state.textDrafts[owner] = "existing draft"
    state.addShareReview(owner, listOf(SkippedAttachment("Cover.psd", SkippedAttachmentReason.UnsupportedType)))
    val items =
      listOf("photo" to "Sunset.jpg", "video" to "Launch.mp4", "expired" to "", "extra" to "Notes.md").map { (id, name) ->
        pendingAttachment(id).copy(fileName = name, base64 = "", preparation = AttachmentPreparation.Preparing) to ChatAttachmentSource { pendingAttachment(id) }
      }

    assertEquals(listOf("photo", "video", "expired"), state.stageImport(state.beginImport(owner), items, 0, 0, 0))
    state.completePreparation("photo", pendingAttachment("photo"))
    state.rejectPreparation("video", ChatComposerAttachmentNotice.Attachment, SkippedAttachmentReason.TooLarge)
    state.rejectPreparation("expired", ChatComposerAttachmentNotice.Attachment, SkippedAttachmentReason.AccessEnded)

    assertEquals(
      listOf(
        "Skipped Cover.psd · Unsupported file type",
        "Skipped Notes.md · Up to 8 attachments",
        "Skipped Launch.mp4 · Too large",
        "Skipped 1 file · Access ended. Share again.",
      ),
      skippedAttachmentLines(
        state.shareReviews.value
          .getValue(owner)
          .skipped,
      ),
    )
    assertEquals(
      "photo",
      state.attachments.value
        .getValue(owner)
        .last()
        .id,
    )
    assertEquals("existing draft", state.textDrafts[owner])
    assertTrue(state.attachmentNotices.value.isEmpty())
  }

  @Test
  fun attachmentAdmissionEnforcesBase64AndDecodedBudgets() {
    val candidates = listOf(pendingAttachment("one", base64 = "AAAA"), pendingAttachment("two", base64 = "AAAA"))

    val base64Bound =
      admitChatAttachments(
        currentAttachments = emptyList(),
        candidates = candidates,
        maxAttachmentCount = 8,
        maxBase64Chars = 4,
        maxDecodedBytes = 100,
      )
    val decodedBound =
      admitChatAttachments(
        currentAttachments = emptyList(),
        candidates = candidates,
        maxAttachmentCount = 8,
        maxBase64Chars = 100,
        maxDecodedBytes = 3,
      )

    assertEquals(listOf(candidates.first()), base64Bound.accepted)
    assertEquals(1, base64Bound.omittedCount)
    assertEquals(listOf(candidates.first()), decodedBound.accepted)
    assertEquals(1, decodedBound.omittedCount)
  }

  @Test
  fun attachmentAdmissionUsesPerKindDecodedBudgets() {
    assertEquals(CHAT_COMPOSER_MAX_IMAGE_DECODED_BYTES, chatComposerAttachmentDecodedByteLimit("image/png"))
    assertEquals(CHAT_COMPOSER_MAX_AUDIO_DECODED_BYTES, chatComposerAttachmentDecodedByteLimit("audio/mpeg"))
    assertEquals(12_386_304L, chatComposerAttachmentDecodedByteLimit("video/mp4"))
    assertEquals(CHAT_COMPOSER_MAX_DOCUMENT_DECODED_BYTES, chatComposerAttachmentDecodedByteLimit("application/pdf"))
  }

  @Test
  fun draftsShareSixtyMiBIndependentOfTheVideoLimit() {
    val state = ChatComposerStateStore()
    val owner = ChatComposerOwner("gateway", "main", "main")
    val sixMiB =
      java.util.Base64
        .getEncoder()
        .encodeToString(ByteArray(6 * 1024 * 1024))
    val pdf = PendingAttachment("pdf", "draft.pdf", "application/pdf", sixMiB)

    repeat(10) {
      assertEquals(0, state.addAttachments(owner.copy(sessionKey = "agent:main:$it"), listOf(pdf)))
    }
    assertEquals(1, state.addAttachments(owner, listOf(pdf.copy(base64 = "YQ=="))))
  }

  @Test
  fun separatelyPaddedFilesFitTheDecodedVideoBudget() {
    val encoder = java.util.Base64.getEncoder()
    val video = PendingAttachment("video", "clip.mp4", "video/mp4", encoder.encodeToString(ByteArray(8 * 1024 * 1024)))

    fun document(bytes: Int) = PendingAttachment("document", "file.pdf", "application/pdf", encoder.encodeToString(ByteArray(bytes)))

    val remaining = 12_386_304 - 8 * 1024 * 1024
    assertEquals(0, admitChatAttachments(listOf(video), listOf(document(remaining))).omittedCount)
    assertEquals(1, admitChatAttachments(listOf(video), listOf(document(remaining + 1))).omittedCount)
  }

  @Test
  fun videoPositionDoesNotRelaxNonVideoAdmissionBudget() {
    val video = PendingAttachment("video", "clip.mp4", "video/mp4", "AAAA")
    val document = PendingAttachment("document", "report.pdf", "application/pdf", "AAAAAAAA")

    fun admit(candidates: List<PendingAttachment>) =
      admitChatAttachments(
        currentAttachments = emptyList(),
        candidates = candidates,
        maxAttachmentCount = 8,
        maxBase64Chars = 100,
        maxDecodedBytes = 9,
        maxNonVideoBase64Chars = 100,
        maxNonVideoDecodedBytes = 3,
      )

    assertEquals(listOf(video), admit(listOf(video, document)).accepted)
    assertEquals(listOf(video), admit(listOf(document, video)).accepted)
  }

  @Test
  fun pendingAttachmentsRemainKeyedAcrossComposerNavigationAndOwnerResolution() {
    val ownerA = ChatComposerOwner(gatewayStableId = "gateway", agentId = "agent-a", sessionKey = "main")
    val ownerB = ChatComposerOwner(gatewayStableId = "gateway", agentId = "agent-b", sessionKey = "session-b")
    val resolvedA = ownerA.copy(sessionKey = "agent:agent-a:device")
    val store = ChatComposerAttachmentStore()
    val first = pendingAttachment("first")
    val second = pendingAttachment("second")
    val late = pendingAttachment("late")
    val importId = store.beginImport(ownerA)

    store.add(ownerA, listOf(first))
    store.add(ownerB, listOf(second))
    assertEquals(listOf(first), store.attachments.value[ownerA])
    assertEquals(listOf(second), store.attachments.value[ownerB])

    store.migrateMatching(resolvedA) { shouldMigrateComposerDraft(it, resolvedA, resolvedA.sessionKey) }
    assertEquals(null, store.attachments.value[ownerA])
    assertEquals(listOf(first), store.attachments.value[resolvedA])
    assertEquals(listOf(second), store.attachments.value[ownerB])

    // Only the decode that was already in flight follows the explicit owner migration.
    store.completeImport(importId, listOf(late))
    assertEquals(listOf(first, late), store.attachments.value[resolvedA])

    val reusedProvisional = pendingAttachment("reused")
    store.add(ownerA, listOf(reusedProvisional))
    assertEquals(listOf(reusedProvisional), store.attachments.value[ownerA])

    store.remove(resolvedA, setOf(first.id, late.id))
    assertEquals(null, store.attachments.value[resolvedA])
  }

  @Test
  fun removingGatewayAttachmentsAlsoCancelsItsInFlightImports() {
    val removed = ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "main", sessionKey = "main")
    val retained = ChatComposerOwner(gatewayStableId = "gateway-b", agentId = "main", sessionKey = "main")
    val store = ChatComposerAttachmentStore()
    val removedAttachment = pendingAttachment("removed")
    val retainedAttachment = pendingAttachment("retained")
    val removedImport = store.beginImport(removed)
    store.add(removed, listOf(removedAttachment))
    store.add(retained, listOf(retainedAttachment))

    store.removeOwners { it.gatewayStableId == "gateway-a" }

    assertEquals(emptyList<PendingAttachment>(), store.get(removed))
    assertEquals(listOf(retainedAttachment), store.get(retained))
    assertEquals(null, store.completeImport(removedImport, listOf(pendingAttachment("late"))))
  }

  @Test
  fun ownerResolutionMigratesParkedDraftsAttachmentsAndImportsAfterNavigation() {
    val provisional = ChatComposerOwner("gateway", "main", "main", routingVerified = false)
    val unrelated = ChatComposerOwner("gateway", "other", "agent:other:device")
    val resolved = ChatComposerOwner("gateway", "work", "agent:work:device")
    val drafts = ChatComposerTextDraftStore()
    val attachments = ChatComposerAttachmentStore()
    val parked = pendingAttachment("parked")
    val late = pendingAttachment("late")
    val unrelatedAttachment = pendingAttachment("unrelated")
    drafts[provisional] = "parked draft"
    drafts[unrelated] = "other draft"
    attachments.add(provisional, listOf(parked))
    attachments.add(unrelated, listOf(unrelatedAttachment))
    val importId = attachments.beginImport(provisional)

    assertEquals(setOf(provisional), drafts.migrateMatching(resolved) { shouldMigrateComposerDraft(it, resolved, resolved.sessionKey) })
    val migration = attachments.migrateMatching(resolved) { shouldMigrateComposerDraft(it, resolved, resolved.sessionKey) }
    attachments.completeImport(importId, listOf(late))

    assertEquals(setOf(provisional), migration.sources)
    assertEquals(0, migration.omittedCount)
    assertEquals("parked draft", drafts[resolved])
    assertEquals("other draft", drafts[unrelated])
    assertEquals(listOf(parked, late), attachments.get(resolved))
    assertEquals(listOf(unrelatedAttachment), attachments.get(unrelated))
  }

  @Test
  fun pendingAttachmentsAreBoundedAcrossComposerOwners() {
    val ownerA = ChatComposerOwner("gateway", "agent-a", "session-a")
    val ownerB = ChatComposerOwner("gateway", "agent-b", "session-b")
    val store =
      ChatComposerAttachmentStore(
        maxTotalAttachmentCount = 8,
        maxTotalBase64Chars = 8,
        maxTotalDecodedBytes = 5,
      )
    val first = pendingAttachment("first", base64 = "AAAA")
    val second = pendingAttachment("second", base64 = "BBBB")

    assertEquals(0, store.add(ownerA, listOf(first)))
    assertEquals(1, store.add(ownerB, listOf(second)))
    assertEquals(listOf(first), store.attachments.value[ownerA])
    assertEquals(null, store.attachments.value[ownerB])
  }

  @Test
  fun ownerMigrationDropsAndReportsAttachmentsBeyondTheDestinationLimit() {
    val from = ChatComposerOwner("gateway", "main", "main", routingVerified = false)
    val to = ChatComposerOwner("gateway", "main", "agent:main:device")
    val store = ChatComposerAttachmentStore()
    val destination = (1..7).map { pendingAttachment("destination-$it") }
    val source = listOf(pendingAttachment("source-1"), pendingAttachment("source-2"))
    store.add(to, destination)
    store.add(from, source)

    assertEquals(1, store.migrateMatching(to) { shouldMigrateComposerDraft(it, to, to.sessionKey) }.omittedCount)
    assertEquals(CHAT_COMPOSER_MAX_ATTACHMENTS, store.attachments.value[to]?.size)
    assertEquals(null, store.attachments.value[from])
    store.remove(to, store.get(to).mapTo(mutableSetOf()) { it.id })
    assertEquals(0, store.migrateMatching(to) { shouldMigrateComposerDraft(it, to, to.sessionKey) }.omittedCount)
    assertEquals(null, store.attachments.value[to])
  }

  @Test
  fun voiceNoteCompletionMustMatchTheRecordingThatStartedIt() {
    val ownerA = ChatComposerOwner("gateway", "agent-a", "session-a")
    val ownerB = ChatComposerOwner("gateway", "agent-b", "session-b")
    val checkpoint = ChatComposerMediaCheckpoint()

    checkpoint.begin(ownerA, mediaAuthorizationId = "auth-a", requestId = "recording-a")
    checkpoint.begin(ownerB, mediaAuthorizationId = "auth-b", requestId = "recording-b")

    assertEquals(null, checkpoint.consume("recording-a"))
    assertEquals(ownerB, checkpoint.owner)
    assertEquals(ChatComposerMediaLease(ownerB, "auth-b"), checkpoint.consume("recording-b"))
    assertEquals(null, checkpoint.owner)
  }

  @Test
  fun imagePickerCheckpointCarriesTheCredentialGenerationThroughRecreation() {
    val owner = ChatComposerOwner("gateway", "agent", "session")
    val checkpoint = ChatComposerMediaCheckpoint()
    checkpoint.begin(owner, mediaAuthorizationId = "media-auth")
    val saverScope = SaverScope { true }
    val saved =
      with(ChatComposerMediaCheckpoint.Saver) {
        saverScope.save(checkpoint)
      }
    val restored = requireNotNull(ChatComposerMediaCheckpoint.Saver.restore(requireNotNull(saved)))

    assertEquals(ChatComposerMediaLease(owner, "media-auth"), restored.consume())
  }

  @Test
  fun voiceRecorderSurvivesOnlyCanonicalOwnerMigration() {
    val provisional = ChatComposerOwner("gateway", "main", "main", routingVerified = false)
    val canonical = ChatComposerOwner("gateway", "work", "agent:work:device")
    val tracker = VoiceNoteRecorderOwnerTracker(provisional)

    assertTrue(tracker.moveTo(canonical, canonical.sessionKey))
    assertFalse(tracker.moveTo(canonical.copy(sessionKey = "agent:work:other"), canonical.sessionKey))
  }

  @Test
  fun composerOwnerUsesTheSameSessionFallbackAsTheViewModel() {
    assertEquals(
      ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "alpha", sessionKey = "agent:alpha:main"),
      resolveChatComposerOwner(
        gatewayStableId = "gateway-a",
        gatewayDefaultAgentId = "main",
        sessionKey = " ",
        mainSessionKey = "agent:alpha:main",
      ),
    )
  }

  @Test
  fun composerOwnerRetainsVerifiedRoutingOnlyForTheSameGateway() {
    val retained = GatewayDefaultAgentOwner(gatewayStableId = "gateway-a", agentId = "agent-a")

    assertEquals(
      ChatComposerOwner(gatewayStableId = "gateway-a", agentId = "agent-a", sessionKey = "main"),
      resolveChatComposerOwner(
        gatewayStableId = "gateway-a",
        gatewayDefaultAgentId = null,
        lastVerifiedOwner = retained,
        sessionKey = "main",
        mainSessionKey = "main",
      ),
    )
    assertFalse(
      resolveChatComposerOwner(
        gatewayStableId = "gateway-b",
        gatewayDefaultAgentId = null,
        lastVerifiedOwner = retained,
        sessionKey = "main",
        mainSessionKey = "main",
      ).routingVerified,
    )
  }

  @Test
  fun routingOwnerRejectsABlankGatewayDefaultAgent() {
    assertEquals(
      null,
      resolveChatComposerRoutingOwner(
        gatewayStableId = "gateway-a",
        gatewayDefaultAgentId = "  ",
        sessionKey = "main",
        mainSessionKey = "main",
      ),
    )
  }

  @Test
  fun sendIsDisabledWhileShareHeadStages() {
    assertFalse(
      chatComposerSendEnabled(
        voiceNoteState = VoiceNoteRecorderState.Idle,
        talkActive = false,
        hasContent = true,
        shareStaging = true,
        sendInFlight = false,
      ),
    )
    assertTrue(
      chatComposerSendEnabled(
        voiceNoteState = VoiceNoteRecorderState.Idle,
        talkActive = false,
        hasContent = true,
        shareStaging = false,
        sendInFlight = false,
      ),
    )
    assertFalse(
      chatComposerSendEnabled(
        voiceNoteState = VoiceNoteRecorderState.Idle,
        talkActive = false,
        hasContent = true,
        shareStaging = false,
        sendInFlight = true,
      ),
    )
  }

  @Test
  fun sendIsDisabledWhileDictationIsActive() {
    assertFalse(
      chatComposerSendEnabled(
        voiceNoteState = VoiceNoteRecorderState.Idle,
        talkActive = false,
        hasContent = true,
        shareStaging = false,
        dictationActive = true,
      ),
    )
  }

  @Test
  fun sendIsDisabledForAPermanentlyUnavailableModel() {
    assertFalse(
      chatComposerSendEnabled(
        voiceNoteState = VoiceNoteRecorderState.Idle,
        talkActive = false,
        hasContent = true,
        shareStaging = false,
        modelUnavailable = true,
      ),
    )
  }

  private fun pendingAttachment(
    id: String,
    base64: String = id,
  ): PendingAttachment =
    PendingAttachment(
      id = id,
      fileName = "$id.jpg",
      mimeType = "image/jpeg",
      base64 = base64,
    )
}
