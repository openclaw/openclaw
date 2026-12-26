package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.SessionEditorAttachment
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.util.UUID

internal enum class ChatComposerAttachmentNotice(
  private val unsupported: Boolean = false,
  private val unreadable: Boolean = false,
) {
  Attachment,
  Image,
  UnsupportedType(unsupported = true),
  MixedOmissions(unsupported = true),
  UnreadableMetadata(unreadable = true),
  UnsupportedAndUnreadable(unsupported = true, unreadable = true),
  ;

  fun combinedWith(other: ChatComposerAttachmentNotice): ChatComposerAttachmentNotice =
    when {
      this == other -> this
      unreadable || other.unreadable -> if (unsupported || other.unsupported) UnsupportedAndUnreadable else UnreadableMetadata
      unsupported || other.unsupported -> MixedOmissions
      else -> Attachment
    }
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
) {
  private val lock = Any()
  private val attachmentStore = ChatComposerAttachmentStore()
  private val mediaOwners = linkedMapOf<String, ChatComposerOwner>()

  val textDrafts =
    ChatComposerTextDraftStore(
      initial = initialDrafts,
      onSnapshotChanged = onDraftSnapshotChanged,
    )
  val attachments = attachmentStore.attachments

  private val attachmentNoticesState =
    MutableStateFlow<Map<ChatComposerOwner, ChatComposerAttachmentNotice>>(emptyMap())
  val attachmentNotices: StateFlow<Map<ChatComposerOwner, ChatComposerAttachmentNotice>> =
    attachmentNoticesState.asStateFlow()

  private val recoveredSends = textDrafts.pendingAdmissions()
  private val sendStatesState =
    MutableStateFlow(
      recoveredSends
        .groupBy(PendingChatComposerSend::owner, PendingChatComposerSend::commandId)
        .mapValues { (_, commandIds) -> ChatComposerSendState(activeOperationIds = commandIds.toSet()) },
    )
  val sendStates: StateFlow<Map<ChatComposerOwner, ChatComposerSendState>> = sendStatesState.asStateFlow()

  fun recoveredSends(): List<PendingChatComposerSend> = recoveredSends

  fun resolveRecoveredSend(
    commandId: String,
    fallbackOwner: ChatComposerOwner,
    admitted: Boolean,
  ) {
    synchronized(lock) {
      val resolvedOwner = textDrafts.resolveAdmission(commandId, admitted)?.owner ?: fallbackOwner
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

  /** Only unsettled work blocks leaving; completed send receipts await their UI without holding navigation. */
  fun hasPendingGatewaySwitchWork(owner: ChatComposerOwner): Boolean =
    synchronized(lock) {
      sendStatesState.value[owner]?.activeOperationIds?.isNotEmpty() == true ||
        attachmentStore.hasPendingImport(owner) ||
        mediaOwners.containsValue(owner)
    }

  fun beginSend(owner: ChatComposerOwner): ChatComposerSendStart =
    synchronized(lock) {
      if (owner in sendStatesState.value || hasPendingImport(owner)) {
        return@synchronized ChatComposerSendStart(ChatComposerSendStartResult.Unavailable)
      }
      val inputSnapshot = textDrafts[owner]
      val attachments = attachmentStore.get(owner)
      if (inputSnapshot.isBlank() && attachments.isEmpty()) {
        return@synchronized ChatComposerSendStart(ChatComposerSendStartResult.Unavailable)
      }
      if (inputSnapshot.length > CHAT_COMPOSER_MAX_SEND_CHARS) {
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
        request = ChatComposerSendRequest(commandId, owner, inputSnapshot.trim(), attachments),
      )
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
        attachmentStore.remove(
          resolvedOwner,
          request.attachments.mapTo(linkedSetOf()) { attachment -> attachment.id },
        )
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
    metadataReadFailed: Boolean = false,
  ): Int =
    synchronized(lock) {
      attachmentStore.add(owner, candidates).also { omitted ->
        recordImportOmissionsLocked(owner, omittedBeforeAdmission + omitted, unsupportedCount, metadataReadFailed)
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
      // Rewind replaces the whole prompt, including images staged during the round trip.
      val omitted = attachmentStore.replace(owner, attachments.toPendingAttachments())
      val notice =
        if (attachments.all { it.mimeType.startsWith("image/", ignoreCase = true) }) {
          ChatComposerAttachmentNotice.Image
        } else {
          ChatComposerAttachmentNotice.Attachment
        }
      recordAttachmentOmissionLocked(owner, omitted, notice)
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
  ) = synchronized(lock) { attachmentStore.remove(owner, ids) }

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
    metadataReadFailed: Boolean = false,
  ) {
    synchronized(lock) {
      attachmentStore.completeImport(importId, candidates)?.let { (owner, omitted) ->
        recordImportOmissionsLocked(owner, omitted + failedCount, unsupportedCount, metadataReadFailed)
      }
    }
  }

  fun cancelMediaImport(importId: Long) = synchronized(lock) { attachmentStore.cancelImport(importId) }

  fun clearAttachmentOmission(owner: ChatComposerOwner) = synchronized(lock) { attachmentNoticesState.value = attachmentNoticesState.value - owner }

  fun reportAttachmentOmission(
    owner: ChatComposerOwner,
    omitted: Int,
  ) = synchronized(lock) { recordAttachmentOmissionLocked(owner, omitted, ChatComposerAttachmentNotice.Attachment) }

  private fun recordImportOmissionsLocked(
    owner: ChatComposerOwner,
    omitted: Int,
    unsupportedCount: Int,
    metadataReadFailed: Boolean,
  ) {
    val notice =
      when {
        unsupportedCount == 0 -> ChatComposerAttachmentNotice.Attachment
        unsupportedCount == omitted -> ChatComposerAttachmentNotice.UnsupportedType
        else -> ChatComposerAttachmentNotice.MixedOmissions
      }
    val combined = if (metadataReadFailed) notice.combinedWith(ChatComposerAttachmentNotice.UnreadableMetadata) else notice
    recordAttachmentOmissionLocked(owner, omitted, combined)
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
      val sources = textSources + attachmentMigration.sources + sendSources + mediaSources + noticeSources

      if (sendSources.isNotEmpty()) {
        val owners = sendSources + to
        val merged = mergeSendStatesLocked(owners)
        sendStatesState.value = (sendStatesState.value - owners) + (to to merged)
      }

      val currentNotices = attachmentNoticesState.value
      val sourceNotices = sources.mapNotNull(currentNotices::get)
      var nextNotices = currentNotices - sources
      val migrationNotice = ChatComposerAttachmentNotice.Attachment.takeIf { attachmentMigration.omittedCount > 0 }
      val nextNotice =
        (sourceNotices + listOfNotNull(currentNotices[to], migrationNotice)).reduceOrNull(ChatComposerAttachmentNotice::combinedWith)
      if (nextNotice != null) nextNotices += (to to nextNotice)
      attachmentNoticesState.value = nextNotices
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
  }

  private fun recordAttachmentOmissionLocked(
    owner: ChatComposerOwner,
    omitted: Int,
    notice: ChatComposerAttachmentNotice,
  ) {
    if (omitted <= 0) return
    val current = attachmentNoticesState.value[owner]
    val resolved = current?.combinedWith(notice) ?: notice
    attachmentNoticesState.value = attachmentNoticesState.value + (owner to resolved)
  }

  private companion object {
    const val CHAT_COMPOSER_MAX_MEDIA_AUTHORIZATIONS = 32
  }
}
