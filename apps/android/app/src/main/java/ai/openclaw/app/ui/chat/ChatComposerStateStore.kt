package ai.openclaw.app.ui.chat

import ai.openclaw.app.SkippedAttachment
import ai.openclaw.app.SkippedAttachmentReason
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatHumanMention
import ai.openclaw.app.chat.ChatReplyTarget
import ai.openclaw.app.chat.SessionEditorAttachment
import ai.openclaw.app.chat.afterTrim
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import java.util.UUID

internal enum class ChatComposerAttachmentNotice {
  Attachment,
  Image,
  UnsupportedType,
  UnreadableMetadata,
}

internal enum class ChatComposerSendStartResult {
  Started,
  Unavailable,
  MessageTooLong,
  CheckpointFull,
}

internal data class ChatComposerSendRequest(
  val commandId: String,
  val owner: ChatComposerOwner,
  val message: String,
  val attachments: List<PendingAttachment>,
  val mentions: List<ChatHumanMention> = emptyList(),
  /** Carries only [attachments]; the draft it was sent from keeps its text and files. */
  val standalone: Boolean = false,
  val reply: ChatReplyTarget? = null,
)

internal data class ChatComposerSendStart(
  val result: ChatComposerSendStartResult,
  val request: ChatComposerSendRequest? = null,
)

internal data class ChatComposerSendState(
  // Stable ids let each completion release its own operation after owner aliases merge.
  val activeOperationIds: Set<String> = emptySet(),
  val pendingAdmissionIds: Set<String> = emptySet(),
) {
  val isEmpty: Boolean get() = activeOperationIds.isEmpty() && pendingAdmissionIds.isEmpty()
}

/** Owns all mutable state keyed by a composer owner and resolves aliases as one transaction. */
internal class ChatComposerStateStore(
  initialDrafts: ChatComposerDraftSnapshot = ChatComposerDraftSnapshot(),
  onDraftSnapshotChanged: (ArrayList<String>) -> Unit = {},
  val replies: ChatReplyDrafts = ChatReplyDrafts(),
) {
  private val lock = Any()
  private val attachmentStore = ChatComposerAttachmentStore()
  private val mediaOwners = linkedMapOf<String, ChatComposerOwner>()
  private val sources = mutableMapOf<String, ChatAttachmentSource>()

  val textDrafts =
    ChatComposerTextDraftStore(
      initial = initialDrafts,
      onSnapshotChanged = onDraftSnapshotChanged,
    )
  val attachments = attachmentStore.attachments
  private val importedMedia = MutableSharedFlow<ChatComposerOwner>(extraBufferCapacity = 1)
  val mediaAdded = importedMedia.asSharedFlow()

  private val attachmentNoticesState =
    MutableStateFlow<Map<ChatComposerOwner, Set<ChatComposerAttachmentNotice>>>(emptyMap())
  val attachmentNotices: StateFlow<Map<ChatComposerOwner, Set<ChatComposerAttachmentNotice>>> =
    attachmentNoticesState.asStateFlow()

  private val recoveredSends = textDrafts.pendingAdmissions()
  private val sendStatesState =
    MutableStateFlow(
      recoveredSends
        .groupBy(PendingChatComposerSend::owner, PendingChatComposerSend::commandId)
        .mapValues { (_, commandIds) -> ChatComposerSendState(activeOperationIds = commandIds.toSet()) },
    )
  val sendStates: StateFlow<Map<ChatComposerOwner, ChatComposerSendState>> = sendStatesState.asStateFlow()

  private val shareReviewStore = ChatShareReviewStore()
  val shareReviews = shareReviewStore.reviews

  fun recoveredSends(): List<PendingChatComposerSend> = recoveredSends

  fun resolveRecoveredSend(
    commandId: String,
    fallbackOwner: ChatComposerOwner,
    admitted: Boolean,
  ) {
    synchronized(lock) {
      val pending = textDrafts.resolveAdmission(commandId, admitted, recovered = true)
      val resolvedOwner = pending?.owner ?: fallbackOwner
      // A voice note has no text, and it never carries the reply waiting in the draft.
      val sent = pending?.inputSnapshot.orEmpty().trim()
      if (admitted && sent.isNotEmpty() && replies[resolvedOwner]?.goesWith(sent) == true) replies[resolvedOwner] = null
      finishActiveSendLocked(fallbackOwner, resolvedOwner, commandId)
    }
  }

  fun tryBeginTrackedSend(owner: ChatComposerOwner): String? =
    synchronized(lock) {
      if (owner in sendStatesState.value) return@synchronized null
      UUID.randomUUID().toString().also { id ->
        sendStatesState.value =
          sendStatesState.value + (owner to ChatComposerSendState(activeOperationIds = setOf(id)))
      }
    }

  fun finishTrackedSend(id: String) {
    synchronized(lock) {
      val (owner, current) =
        sendStatesState.value.entries.firstOrNull { (_, state) -> id in state.activeOperationIds } ?: return
      val next = current.copy(activeOperationIds = current.activeOperationIds - id)
      sendStatesState.value =
        if (next.isEmpty) sendStatesState.value - owner else sendStatesState.value + (owner to next)
    }
  }

  fun hasPendingImport(owner: ChatComposerOwner): Boolean = synchronized(lock) { attachmentStore.hasPendingImport(owner) }

  /** True only until picked files have a name and a place in the draft; each then shows its own state. */
  fun isImporting(owner: ChatComposerOwner): Boolean = synchronized(lock) { attachmentStore.isImporting(owner) }

  /** Only unsettled work blocks leaving; completed send receipts await their UI without holding navigation. */
  fun hasPendingGatewaySwitchWork(owner: ChatComposerOwner): Boolean =
    synchronized(lock) {
      sendStatesState.value[owner]?.activeOperationIds?.isNotEmpty() == true ||
        attachmentStore.hasPendingImport(owner) ||
        mediaOwners.containsValue(owner)
    }

  fun beginSend(owner: ChatComposerOwner): ChatComposerSendStart =
    synchronized(lock) {
      if (owner in sendStatesState.value || hasPendingImport(owner) || attachmentStore.get(owner).any { it.preparation != AttachmentPreparation.Ready }) {
        return@synchronized ChatComposerSendStart(ChatComposerSendStartResult.Unavailable)
      }
      val inputSnapshot = textDrafts[owner]
      val attachments = attachmentStore.get(owner)
      if (inputSnapshot.isBlank() && attachments.isEmpty()) {
        return@synchronized ChatComposerSendStart(ChatComposerSendStartResult.Unavailable)
      }
      val draft = inputSnapshot.trim()
      val reply = replies[owner]?.takeIf { it.goesWith(draft) }
      val message = reply?.messageFor(draft) ?: draft
      val quoteLength = message.length - draft.length
      if (maxOf(inputSnapshot.length, message.length) > CHAT_COMPOSER_MAX_SEND_CHARS) {
        return@synchronized ChatComposerSendStart(ChatComposerSendStartResult.MessageTooLong)
      }
      val commandId = UUID.randomUUID().toString()
      if (!textDrafts.beginAdmission(commandId, owner, inputSnapshot)) {
        return@synchronized ChatComposerSendStart(ChatComposerSendStartResult.CheckpointFull)
      }
      sendStatesState.value =
        sendStatesState.value + (owner to ChatComposerSendState(activeOperationIds = setOf(commandId)))
      ChatComposerSendStart(
        result = ChatComposerSendStartResult.Started,
        request =
          ChatComposerSendRequest(
            commandId,
            owner,
            message = message,
            attachments = attachments,
            mentions =
              textDrafts
                .pendingAdmission(commandId)
                ?.mentions
                .orEmpty()
                .afterTrim(inputSnapshot)
                .map { it.copy(start = it.start + quoteLength, end = it.end + quoteLength) },
            reply = reply,
          ),
      )
    }

  /** Sends a finished recording by itself. Null leaves the recording with the caller. */
  fun beginVoiceNoteSend(
    owner: ChatComposerOwner,
    mediaAuthorizationId: String,
    recording: PendingAttachment,
  ): ChatComposerSendRequest? =
    synchronized(lock) {
      if (mediaOwners[mediaAuthorizationId] != owner || owner in sendStatesState.value) return@synchronized null
      val commandId = UUID.randomUUID().toString()
      if (!textDrafts.beginAdmission(commandId, owner, "")) return@synchronized null
      mediaOwners.remove(mediaAuthorizationId)
      sendStatesState.value =
        sendStatesState.value + (owner to ChatComposerSendState(activeOperationIds = setOf(commandId)))
      ChatComposerSendRequest(commandId, owner, message = "", attachments = listOf(recording), standalone = true)
    }

  fun completeSend(
    request: ChatComposerSendRequest,
    accepted: Boolean?,
  ) {
    synchronized(lock) {
      val pending =
        if (accepted == null) {
          textDrafts.pendingAdmission(request.commandId)
        } else {
          textDrafts.resolveAdmission(request.commandId, accepted)
        }
      val resolvedOwner = pending?.owner ?: request.owner
      if (accepted == null || pending == null) {
        finishActiveSendLocked(request.owner, resolvedOwner, request.commandId)
        return
      }
      if (accepted) {
        replies.consume(resolvedOwner, request.reply)
        attachmentStore.remove(
          resolvedOwner,
          request.attachments.mapTo(linkedSetOf()) { attachment -> attachment.id },
        )
        shareReviewStore.removeOwners { it == resolvedOwner }
      } else if (request.standalone) {
        // A refused recording exists nowhere else, so it waits in the draft.
        addAttachments(resolvedOwner, request.attachments)
      }
      finishActiveSendLocked(
        owner = request.owner,
        resolvedOwner = resolvedOwner,
        activeOperationId = request.commandId,
        pendingAdmissionId = request.commandId,
      )
    }
  }

  fun acknowledgeSendAdmission(
    owner: ChatComposerOwner,
    id: String,
  ) {
    synchronized(lock) {
      val current = sendStatesState.value[owner] ?: return
      if (id !in current.pendingAdmissionIds) return
      val next = current.copy(pendingAdmissionIds = current.pendingAdmissionIds - id)
      sendStatesState.value =
        if (next.isEmpty) sendStatesState.value - owner else sendStatesState.value + (owner to next)
    }
  }

  fun beginMediaAcquisition(owner: ChatComposerOwner): String? {
    owner.gatewayStableId?.trim()?.takeIf { it.isNotEmpty() } ?: return null
    return synchronized(lock) {
      while (mediaOwners.size >= CHAT_COMPOSER_MAX_MEDIA_AUTHORIZATIONS) {
        mediaOwners.remove(mediaOwners.keys.firstOrNull() ?: break)
      }
      UUID.randomUUID().toString().also { id -> mediaOwners[id] = owner }
    }
  }

  fun isMediaAcquisitionActive(id: String): Boolean = synchronized(lock) { id in mediaOwners }

  fun cancelMediaAcquisition(id: String) = synchronized(lock) { mediaOwners.remove(id) }

  fun addAttachments(
    owner: ChatComposerOwner,
    candidates: List<PendingAttachment>,
    omittedBeforeAdmission: Int = 0,
    unsupportedCount: Int = 0,
    unreadableMetadataCount: Int = 0,
  ): Int =
    synchronized(lock) {
      attachmentStore.add(owner, candidates).also { omitted ->
        recordImportOmissionsLocked(owner, omittedBeforeAdmission + omitted, unsupportedCount, unreadableMetadataCount)
      }
    }

  fun seedForkDraft(
    owner: ChatComposerOwner,
    text: String?,
    attachments: List<SessionEditorAttachment>,
  ) {
    synchronized(lock) {
      if (textDrafts[owner].isNotEmpty() || attachmentStore.get(owner).isNotEmpty() || hasPendingGatewaySwitchWork(owner)) return
      restoreSessionEditor(textDrafts.captureForRestore(owner), text, attachments)
    }
  }

  fun restoreSessionEditor(
    guard: ChatDraftTextGuard,
    text: String?,
    attachments: List<SessionEditorAttachment>,
  ) {
    synchronized(lock) {
      val owner = textDrafts.takeRestoreOwner(guard) ?: return
      textDrafts[owner] = text.orEmpty()
      replies[owner] = null
      // Rewind replaces the whole prompt, including images staged during the round trip.
      val omitted = attachmentStore.replace(owner, attachments.toPendingAttachments())
      releaseUnusedSourcesLocked()
      val notice =
        if (attachments.all { it.mimeType.startsWith("image/", ignoreCase = true) }) {
          ChatComposerAttachmentNotice.Image
        } else {
          ChatComposerAttachmentNotice.Attachment
        }
      recordAttachmentOmissionLocked(owner, omitted, setOf(notice))
    }
  }

  fun addAuthorizedAttachments(
    owner: ChatComposerOwner,
    mediaAuthorizationId: String,
    candidates: List<PendingAttachment>,
  ): Int? =
    synchronized(lock) {
      if (mediaOwners.remove(mediaAuthorizationId) != owner) return@synchronized null
      addAttachments(owner, candidates)
    }

  fun removeAttachments(
    owner: ChatComposerOwner,
    ids: Set<String>,
  ) = synchronized(lock) {
    attachmentStore.remove(owner, ids)
    releaseUnusedSourcesLocked()
  }

  /** Holds Send for this composer while an import that needs no picker lease is described. */
  fun beginImport(owner: ChatComposerOwner): Long = synchronized(lock) { attachmentStore.beginImport(owner) }

  /** Shows every accepted file at once, in picked order, before any of them is read. */
  fun stageImport(
    importId: Long,
    items: List<Pair<PendingAttachment, ChatAttachmentSource>>,
    omittedCount: Int,
    unsupportedCount: Int,
    unreadableMetadataCount: Int,
  ): List<String> =
    synchronized(lock) {
      items.forEach { (item, source) -> sources[item.id] = source }
      attachmentStore.completeImport(importId, items.map { it.first })?.let { (owner, omitted) ->
        val staged = attachmentStore.get(owner).mapTo(mutableSetOf()) { it.id }
        val named = skipLocked(owner, items.map { it.first }.filterNot { it.id in staged }, SkippedAttachmentReason.TooMany)
        recordImportOmissionsLocked(owner, omittedCount + if (named) 0 else omitted, unsupportedCount, unreadableMetadataCount)
        if (omitted < items.size) importedMedia.tryEmit(owner)
      }
      releaseUnusedSourcesLocked()
      items.map { it.first.id }.filter { it in sources }
    }

  /** A file removed or cleared while it was being read never comes back. */
  fun completePreparation(
    id: String,
    loaded: PendingAttachment,
  ) {
    synchronized(lock) {
      val owner = attachmentStore.ownerOf(id)
      val waiting = owner?.let(attachmentStore::get)?.filter { it.id == id }.orEmpty()
      val fits = attachmentStore.settle(id) { loaded.copy(id = id, preparation = AttachmentPreparation.Ready) }
      if (!fits && owner != null && !skipLocked(owner, waiting, SkippedAttachmentReason.TooLarge)) {
        recordAttachmentOmissionLocked(owner, 1, setOf(ChatComposerAttachmentNotice.Attachment))
      }
      releaseUnusedSourcesLocked()
    }
  }

  fun failPreparation(id: String) {
    synchronized(lock) { attachmentStore.settle(id) { it.copy(preparation = AttachmentPreparation.Failed) } }
  }

  /** Drops a file that another attempt cannot fix and says why. */
  fun rejectPreparation(
    id: String,
    notice: ChatComposerAttachmentNotice,
    reason: SkippedAttachmentReason? = null,
  ): PendingAttachment? =
    synchronized(lock) {
      val owner = attachmentStore.ownerOf(id) ?: return@synchronized null
      val rejected = attachmentStore.get(owner).first { it.id == id }
      removeAttachments(owner, setOf(id))
      if (reason == null || !skipLocked(owner, listOf(rejected), reason)) recordAttachmentOmissionLocked(owner, 1, setOf(notice))
      rejected
    }

  fun retryPreparation(id: String): ChatAttachmentSource? =
    synchronized(lock) {
      val owner = attachmentStore.ownerOf(id) ?: return@synchronized null
      if (attachmentStore.get(owner).first { it.id == id }.preparation != AttachmentPreparation.Failed) return@synchronized null
      attachmentStore.settle(id) { it.copy(preparation = AttachmentPreparation.Preparing) }
      sources[id]
    }

  fun addShareReview(
    owner: ChatComposerOwner,
    skipped: List<SkippedAttachment>,
  ) = synchronized(lock) { shareReviewStore.add(owner, skipped) }

  fun clearShareReview(owner: ChatComposerOwner) = synchronized(lock) { shareReviewStore.removeOwners { it == owner } }

  private fun skipLocked(
    owner: ChatComposerOwner,
    items: List<PendingAttachment>,
    reason: SkippedAttachmentReason,
  ): Boolean {
    if (owner !in shareReviews.value) return false
    shareReviewStore.add(owner, items.map { SkippedAttachment(it.fileName.ifBlank { null }, reason) })
    return true
  }

  private fun releaseUnusedSourcesLocked() {
    val waiting =
      attachmentStore.attachments.value.values
        .flatten()
        .filter { it.preparation != AttachmentPreparation.Ready }
        .mapTo(mutableSetOf()) { it.id }
    val unused = sources.filterKeys { it !in waiting }
    sources.keys.removeAll(unused.keys)
    unused.values.forEach { it.release() }
  }

  fun beginMediaImport(
    owner: ChatComposerOwner,
    mediaAuthorizationId: String,
    mainSessionKey: String,
  ): Long? =
    synchronized(lock) {
      val authorizedOwner = mediaOwners.remove(mediaAuthorizationId) ?: return@synchronized null
      if (authorizedOwner != owner && !shouldMigrateComposerDraft(authorizedOwner, owner, mainSessionKey)) {
        return@synchronized null
      }
      attachmentStore.beginImport(owner)
    }

  fun completeMediaImport(
    importId: Long,
    candidates: List<PendingAttachment>,
    failedCount: Int,
    unsupportedCount: Int = 0,
    unreadableMetadataCount: Int = 0,
  ) {
    synchronized(lock) {
      attachmentStore.completeImport(importId, candidates)?.let { (owner, omitted) ->
        recordImportOmissionsLocked(owner, omitted + failedCount, unsupportedCount, unreadableMetadataCount)
        if (omitted < candidates.size) importedMedia.tryEmit(owner)
      }
    }
  }

  fun cancelMediaImport(importId: Long) = synchronized(lock) { attachmentStore.cancelImport(importId) }

  fun clearAttachmentOmission(owner: ChatComposerOwner) = synchronized(lock) { attachmentNoticesState.value = attachmentNoticesState.value - owner }

  fun reportAttachmentOmission(
    owner: ChatComposerOwner,
    omitted: Int,
  ) = synchronized(lock) { recordAttachmentOmissionLocked(owner, omitted, setOf(ChatComposerAttachmentNotice.Attachment)) }

  private fun recordImportOmissionsLocked(
    owner: ChatComposerOwner,
    omitted: Int,
    unsupportedCount: Int,
    unreadableMetadataCount: Int,
  ) {
    if (omitted <= 0) return
    val reasons =
      buildSet {
        if (unsupportedCount > 0) add(ChatComposerAttachmentNotice.UnsupportedType)
        if (unreadableMetadataCount > 0) add(ChatComposerAttachmentNotice.UnreadableMetadata)
        if (omitted > unsupportedCount + unreadableMetadataCount) add(ChatComposerAttachmentNotice.Attachment)
      }
    recordAttachmentOmissionLocked(owner, omitted, reasons)
  }

  /** Migrates every state surface and returns aliases owned by external queues. */
  fun resolveAliases(
    to: ChatComposerOwner,
    mainSessionKey: String,
  ): Set<ChatComposerOwner> =
    synchronized(lock) {
      val mediaSources =
        mediaOwners.values.filterTo(linkedSetOf()) { source ->
          shouldMigrateComposerDraft(source, to, mainSessionKey)
        }
      if (mediaSources.isNotEmpty()) {
        mediaOwners.replaceAll { _, owner -> if (owner in mediaSources) to else owner }
      }

      val textSources = textDrafts.migrateMatching(to = to, mainSessionKey = mainSessionKey)
      val attachmentMigration = attachmentStore.migrateMatching(to = to, mainSessionKey = mainSessionKey)
      val sendSources = sendStatesState.value.keys.filterTo(linkedSetOf()) { source -> shouldMigrateComposerDraft(source, to, mainSessionKey) }
      val noticeSources =
        attachmentNoticesState.value.keys.filterTo(linkedSetOf()) { source ->
          shouldMigrateComposerDraft(source, to, mainSessionKey)
        }
      val reviewSources = shareReviewStore.migrateMatching(to, mainSessionKey)
      val replySources =
        replies.targets.value.keys
          .filterTo(linkedSetOf()) { source -> shouldMigrateComposerDraft(source, to, mainSessionKey) }
      replies.migrate(replySources, to)
      val sources = textSources + replySources + attachmentMigration.sources + sendSources + mediaSources + noticeSources + reviewSources

      if (sendSources.isNotEmpty()) {
        val owners = sendSources + to
        val merged = mergeSendStatesLocked(owners)
        sendStatesState.value = (sendStatesState.value - owners) + (to to merged)
      }

      val currentNotices = attachmentNoticesState.value
      var nextNotices = currentNotices - sources
      val reasons =
        buildSet {
          sources.forEach { addAll(currentNotices[it].orEmpty()) }
          addAll(currentNotices[to].orEmpty())
          if (attachmentMigration.omittedCount > 0) add(ChatComposerAttachmentNotice.Attachment)
        }
      if (reasons.isNotEmpty()) nextNotices += (to to reasons)
      attachmentNoticesState.value = nextNotices
      releaseUnusedSourcesLocked()
      sources
    }

  fun removeMediaOwners(matches: (ChatComposerOwner) -> Boolean) {
    synchronized(lock) { removeMediaOwnersLocked(matches) }
  }

  fun removeOwners(
    matches: (ChatComposerOwner) -> Boolean,
    retainedSendId: String? = null,
  ) {
    synchronized(lock) {
      removeMediaOwnersLocked(matches)
      textDrafts.removeOwners(matches)
      shareReviewStore.removeOwners(matches)
      replies.removeOwners(matches)
      val currentSendStates = sendStatesState.value
      var nextSendStates = currentSendStates.filterKeys { !matches(it) }
      val retainedEntry =
        retainedSendId?.let { id ->
          currentSendStates.entries.firstOrNull { (_, state) -> id in state.activeOperationIds }
        }
      if (retainedEntry != null && matches(retainedEntry.key)) {
        val retainedState =
          ChatComposerSendState(activeOperationIds = setOf(requireNotNull(retainedSendId)))
        nextSendStates += retainedEntry.key to retainedState
      }
      sendStatesState.value = nextSendStates
      attachmentNoticesState.value = attachmentNoticesState.value.filterKeys { !matches(it) }
    }
  }

  private fun finishActiveSendLocked(
    owner: ChatComposerOwner,
    resolvedOwner: ChatComposerOwner,
    activeOperationId: String,
    pendingAdmissionId: String? = null,
  ) {
    val sources = setOf(owner, resolvedOwner)
    val merged = mergeSendStatesLocked(sources)
    val pendingAdmissionIds =
      pendingAdmissionId?.let { merged.pendingAdmissionIds + it } ?: merged.pendingAdmissionIds
    val next =
      merged.copy(
        activeOperationIds = merged.activeOperationIds - activeOperationId,
        pendingAdmissionIds = pendingAdmissionIds,
      )
    sendStatesState.value =
      (sendStatesState.value - sources).let { retained ->
        if (next.isEmpty) retained else retained + (resolvedOwner to next)
      }
  }

  private fun mergeSendStatesLocked(owners: Set<ChatComposerOwner>): ChatComposerSendState =
    owners
      .mapNotNull(sendStatesState.value::get)
      .fold(ChatComposerSendState()) { merged, current ->
        ChatComposerSendState(
          activeOperationIds = merged.activeOperationIds + current.activeOperationIds,
          pendingAdmissionIds = merged.pendingAdmissionIds + current.pendingAdmissionIds,
        )
      }

  private fun removeMediaOwnersLocked(matches: (ChatComposerOwner) -> Boolean) {
    mediaOwners.entries.removeAll { matches(it.value) }
    attachmentStore.removeOwners(matches)
    releaseUnusedSourcesLocked()
  }

  private fun recordAttachmentOmissionLocked(
    owner: ChatComposerOwner,
    omitted: Int,
    reasons: Set<ChatComposerAttachmentNotice>,
  ) {
    if (omitted <= 0) return
    val resolved = attachmentNoticesState.value[owner].orEmpty() + reasons
    attachmentNoticesState.value = attachmentNoticesState.value + (owner to resolved)
  }

  private companion object {
    const val CHAT_COMPOSER_MAX_MEDIA_AUTHORIZATIONS = 32
  }
}
