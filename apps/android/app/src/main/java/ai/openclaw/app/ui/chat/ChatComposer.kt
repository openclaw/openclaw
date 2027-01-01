package ai.openclaw.app.ui.chat

import ai.openclaw.app.AttachmentMetadataReadException
import ai.openclaw.app.ChatDraft
import ai.openclaw.app.ChatDraftPlacement
import ai.openclaw.app.ChatShareDraft
import ai.openclaw.app.SharedAttachment
import ai.openclaw.app.UnsupportedSharedAttachmentException
import ai.openclaw.app.chat.CHAT_COMPOSER_MAX_IMAGE_DECODED_BYTES
import ai.openclaw.app.chat.CHAT_MAX_HUMAN_MENTIONS
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatHumanMention
import ai.openclaw.app.chat.ChatMentionCandidate
import ai.openclaw.app.chat.OUTBOX_MAX_COMMAND_ATTACHMENT_BYTES
import ai.openclaw.app.chat.OUTBOX_MAX_VIDEO_COMMAND_ATTACHMENT_BYTES
import ai.openclaw.app.chat.VoiceNoteRecorderState
import ai.openclaw.app.chat.afterEdit
import ai.openclaw.app.chat.chatMentionQuery
import ai.openclaw.app.chat.decodeChatHumanMentions
import ai.openclaw.app.chat.encodeChatHumanMentions
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.saveable.listSaver
import kotlinx.coroutines.CancellationException
import java.util.WeakHashMap

internal const val CHAT_COMPOSER_MAX_DRAFT_OWNERS = 16
internal const val CHAT_COMPOSER_DRAFT_SNAPSHOT_MAX_CHARS = 64 * 1024
internal const val CHAT_COMPOSER_MAX_SEND_CHARS = 20_000
private const val CHAT_COMPOSER_DRAFT_SNAPSHOT_FIELDS = 8
private const val CHAT_COMPOSER_DRAFT_RECORD = "draft"
private const val CHAT_COMPOSER_PENDING_SEND_RECORD = "pending-send"
private const val CHAT_COMPOSER_PENDING_SEND_WITHOUT_INPUT_RECORD = "pending-send-without-input"
private const val CHAT_COMPOSER_PENDING_MENTIONS_RECORD = "pending-mentions"

internal data class PendingChatComposerSend(
  val commandId: String,
  val owner: ChatComposerOwner,
  val inputSnapshot: String?,
  val mentions: List<ChatHumanMention> = emptyList(),
)

internal data class ChatComposerDraftSnapshot(
  val drafts: Map<ChatComposerOwner, String> = emptyMap(),
  val pendingSends: List<PendingChatComposerSend> = emptyList(),
  val mentions: Map<ChatComposerOwner, List<ChatHumanMention>> = emptyMap(),
)

internal class ChatDraftTextGuard(
  val text: String,
)

internal class ChatComposerTextDraftStore(
  initial: ChatComposerDraftSnapshot = ChatComposerDraftSnapshot(),
  private val onSnapshotChanged: (ArrayList<String>) -> Unit = {},
) {
  private val drafts = mutableStateListOf<Pair<ChatComposerOwner, String>>()
  private val mentions = mutableStateMapOf<ChatComposerOwner, List<ChatHumanMention>>()
  private var initialShareOwner: ChatComposerOwner? = null
  private var initialShareCommandId: String? = null
  private var saveInitialShare: (ArrayList<String>?) -> Unit = {}

  // Only in-flight rewind/fork requests retain a guard.
  private val restoreGuards = WeakHashMap<ChatDraftTextGuard, ChatComposerOwner>()
  private val pendingSends = LinkedHashMap<String, PendingChatComposerSend>()

  init {
    initial.drafts.forEach { (owner, text) ->
      drafts.add(owner to text)
    }
    mentions.putAll(initial.mentions)
    initial.pendingSends.forEach { pending -> pendingSends[pending.commandId] = pending }
  }

  operator fun get(owner: ChatComposerOwner): String = draftText(owner).orEmpty()

  fun mentions(owner: ChatComposerOwner): List<ChatHumanMention> = mentions[owner].orEmpty()

  /** Puts the chosen person where their name was being typed. Picking never happens by typing alone. */
  fun mention(
    owner: ChatComposerOwner,
    person: ChatMentionCandidate,
  ) {
    val text = this[owner]
    val chosen = mentions(owner)
    val start = text.length - (chatMentionQuery(text, chosen) ?: return).length - 1
    replace(owner, "${text.take(start)}@${person.name} ", chosen + ChatHumanMention(person.profileId, start, start + 1 + person.name.length))
  }

  fun captureForRestore(owner: ChatComposerOwner): ChatDraftTextGuard =
    synchronized(restoreGuards) {
      ChatDraftTextGuard(this[owner]).also { restoreGuards[it] = owner }
    }

  fun takeRestoreOwner(guard: ChatDraftTextGuard): ChatComposerOwner? = synchronized(restoreGuards) { restoreGuards.remove(guard)?.takeIf { this[it] == guard.text } }

  fun restoreInitialShareText(
    checkpoint: List<String>?,
    save: (ArrayList<String>?) -> Unit,
  ) {
    saveInitialShare = save
    initialShareCommandId = checkpoint?.singleOrNull()
    initialShareOwner = checkpoint?.let(::chatComposerOwnerFromCheckpointValues)
  }

  fun acknowledgeInitialShareText(owner: ChatComposerOwner) {
    initialShareOwner = owner
    publishSnapshot()
  }

  private fun publishSnapshot() {
    mentions.keys.retainAll(drafts.mapTo(mutableSetOf()) { it.first })
    synchronized(restoreGuards) { restoreGuards.entries.removeAll { (guard, owner) -> this[owner] != guard.text } }
    val shared = initialShareOwner ?: return onSnapshotChanged(snapshot())
    var omitted = false
    onSnapshotChanged(snapshot { if (it == shared) omitted = true })
    if (draftText(shared) == null) initialShareOwner = null
    saveInitialShare(if (omitted) null else ArrayList(initialShareOwner?.toCheckpointValues().orEmpty()))
  }

  private fun draftText(owner: ChatComposerOwner): String? = drafts.firstOrNull { it.first == owner }?.second

  operator fun set(
    owner: ChatComposerOwner,
    value: String,
  ) = replace(owner, value, mentions(owner).afterEdit(this[owner], value))

  private fun replace(
    owner: ChatComposerOwner,
    value: String,
    named: List<ChatHumanMention>,
  ) {
    if (named.isEmpty()) mentions.remove(owner) else mentions[owner] = named
    val existed = drafts.removeAll { it.first == owner }
    if (value.isEmpty()) {
      publishSnapshot()
      return
    }
    if (!existed) {
      while (drafts.size >= CHAT_COMPOSER_MAX_DRAFT_OWNERS) {
        drafts.removeAt(0)
      }
    }
    drafts.add(owner to value)
    publishSnapshot()
  }

  fun migrate(
    from: ChatComposerOwner,
    to: ChatComposerOwner,
  ) {
    if (from == to) return
    if (initialShareOwner == from) initialShareOwner = to
    synchronized(restoreGuards) { restoreGuards.replaceAll { _, owner -> if (owner == from) to else owner } }
    val draft = draftText(from)
    val named = mentions(from)
    drafts.removeAll { it.first == from }
    val existing = draftText(to)
    var changed = false
    pendingSends.toMap().forEach { (commandId, pending) ->
      if (pending.owner == from) {
        changed = true
        pendingSends[commandId] = pending.copy(owner = to)
      }
    }
    if (draft == null) {
      if (changed) publishSnapshot()
      return
    }
    val merged = requireNotNull(mergeChatComposerDraftText(existing, draft))
    replace(to, merged, mergeChatHumanMentions(merged, existing, mentions(to), named))
  }

  /** Resolves every parked alias, including drafts not visited since gateway hello. */
  fun migrateMatching(
    to: ChatComposerOwner,
    mainSessionKey: String,
  ): Set<ChatComposerOwner> {
    val guardedOwners = synchronized(restoreGuards) { restoreGuards.values.toList() }
    val sources =
      (drafts.map { it.first } + pendingSends.values.map(PendingChatComposerSend::owner) + guardedOwners)
        .filterTo(linkedSetOf()) { source -> shouldMigrateComposerDraft(source, to, mainSessionKey) }
    sources.forEach { source -> migrate(from = source, to = to) }
    return sources
  }

  /** Checkpoints the pre-send draft with the id that the durable outbox will use. */
  fun beginAdmission(
    commandId: String,
    owner: ChatComposerOwner,
    inputSnapshot: String,
  ): Boolean {
    check(commandId !in pendingSends)
    if (inputSnapshot.length > CHAT_COMPOSER_MAX_SEND_CHARS) return false
    val pending = PendingChatComposerSend(commandId, owner, inputSnapshot, mentions(owner).afterEdit(this[owner], inputSnapshot))
    val checkpointChars =
      (pendingSends.values + pending).sumOf { pendingSendCheckpointEntry(it, includeInput = true).sumOf(String::length) }
    if (checkpointChars > CHAT_COMPOSER_DRAFT_SNAPSHOT_MAX_CHARS) return false
    pendingSends[commandId] = pending
    if (draftText(owner) == inputSnapshot) {
      if (initialShareOwner == owner) {
        initialShareOwner = null
        initialShareCommandId = commandId
        saveInitialShare(arrayListOf(commandId))
      }
      drafts.removeAll { it.first == owner }
    }
    publishSnapshot()
    return true
  }

  /** Resolves one live or process-restored send without clearing text edited after admission. */
  fun resolveAdmission(
    commandId: String,
    admitted: Boolean,
  ): PendingChatComposerSend? {
    val pending = pendingSends.remove(commandId) ?: return null
    if (initialShareCommandId == commandId) {
      initialShareCommandId = null
      if (admitted) saveInitialShare(arrayListOf()) else initialShareOwner = pending.owner
    }
    val current = draftText(pending.owner)
    if (!admitted) {
      val restored = mergeChatComposerDraftText(pending.inputSnapshot, current)
      if (restored != null) {
        val named = mergeChatHumanMentions(restored, pending.inputSnapshot, pending.mentions, mentions(pending.owner))
        drafts.removeAll { it.first == pending.owner }
        drafts.add(pending.owner to restored)
        if (named.isEmpty()) mentions.remove(pending.owner) else mentions[pending.owner] = named
      }
    }
    publishSnapshot()
    return pending
  }

  fun pendingAdmissions(): List<PendingChatComposerSend> = pendingSends.values.toList()

  fun pendingAdmission(commandId: String): PendingChatComposerSend? = pendingSends[commandId]

  fun removeOwners(matches: (ChatComposerOwner) -> Boolean) {
    synchronized(restoreGuards) { restoreGuards.values.removeAll(matches) }
    val owners = drafts.map { it.first }.filterTo(linkedSetOf(), matches)
    val removedPending = pendingSends.entries.removeAll { matches(it.value.owner) }
    if (owners.isEmpty() && !removedPending) return
    drafts.removeAll { it.first in owners }
    publishSnapshot()
  }

  internal fun snapshot(onOmitted: (ChatComposerOwner) -> Unit = {}): ArrayList<String> {
    var remainingChars = CHAT_COMPOSER_DRAFT_SNAPSHOT_MAX_CHARS
    val records = mutableListOf<List<String>>()
    // Pending ids are the crash-consistency boundary. Always checkpoint the marker; keep its
    // draft too when it fits, so restart can restore it only after proving no outbox row exists.
    pendingSends.values.forEach { pending ->
      val fullEntry = pendingSendCheckpointEntry(pending, includeInput = true)
      val entry =
        if (fullEntry.sumOf(String::length) <= remainingChars) {
          fullEntry
        } else {
          pendingSendCheckpointEntry(pending, includeInput = false)
        }
      records += entry
      remainingChars -= entry.sumOf(String::length)
      if (entry === fullEntry && pending.mentions.isNotEmpty()) {
        records += listOf(CHAT_COMPOSER_PENDING_MENTIONS_RECORD) + pending.owner.toCheckpointValues() + listOf(pending.commandId, encodeChatHumanMentions(pending.mentions))
      }
    }
    val retainedNewestFirst = mutableListOf<List<String>>()
    // SavedStateHandle is written into the Activity transaction. Keep the full in-memory drafts,
    // but checkpoint only the newest complete entries that fit the bounded process-death budget.
    for ((owner, text) in drafts.asReversed()) {
      val entry = listOf(CHAT_COMPOSER_DRAFT_RECORD) + owner.toCheckpointValues() + listOf(encodeChatHumanMentions(mentions(owner)), text)
      val entryChars = entry.sumOf(String::length)
      if (entryChars > remainingChars) {
        onOmitted(owner)
        continue
      }
      retainedNewestFirst += entry
      remainingChars -= entryChars
    }
    records += retainedNewestFirst.asReversed()
    return ArrayList(records.flatten())
  }
}

private fun pendingSendCheckpointEntry(
  pending: PendingChatComposerSend,
  includeInput: Boolean,
): List<String> =
  listOf(if (includeInput) CHAT_COMPOSER_PENDING_SEND_RECORD else CHAT_COMPOSER_PENDING_SEND_WITHOUT_INPUT_RECORD) +
    pending.owner.toCheckpointValues() +
    listOf(pending.commandId, if (includeInput) pending.inputSnapshot.orEmpty() else "")

internal fun chatComposerTextDraftsFromSnapshot(values: List<String>?): ChatComposerDraftSnapshot {
  if (values == null || values.size % CHAT_COMPOSER_DRAFT_SNAPSHOT_FIELDS != 0) {
    return ChatComposerDraftSnapshot()
  }
  val restored = LinkedHashMap<ChatComposerOwner, String>()
  val pending = mutableListOf<PendingChatComposerSend>()
  val mentions = mutableMapOf<ChatComposerOwner, List<ChatHumanMention>>()
  values.chunked(CHAT_COMPOSER_DRAFT_SNAPSHOT_FIELDS).forEach { entry ->
    val owner = chatComposerOwnerFromCheckpointValues(entry.subList(1, 6)) ?: return@forEach
    when (entry[0]) {
      CHAT_COMPOSER_DRAFT_RECORD -> {
        if (entry[7].isNotEmpty()) {
          restored[owner] = entry[7]
          decodeChatHumanMentions(entry[6]).takeIf { it.isNotEmpty() }?.let { mentions[owner] = it }
        }
      }

      CHAT_COMPOSER_PENDING_SEND_RECORD, CHAT_COMPOSER_PENDING_SEND_WITHOUT_INPUT_RECORD -> {
        if (entry[6].isNotEmpty()) {
          pending += PendingChatComposerSend(entry[6], owner, entry[7].takeIf { entry[0] == CHAT_COMPOSER_PENDING_SEND_RECORD })
        }
      }

      CHAT_COMPOSER_PENDING_MENTIONS_RECORD -> {
        val index = pending.indexOfFirst { it.commandId == entry[6] }
        if (index >= 0) pending[index] = pending[index].copy(mentions = decodeChatHumanMentions(entry[7]))
      }
    }
  }
  return ChatComposerDraftSnapshot(drafts = restored, pendingSends = pending, mentions = mentions)
}

private fun mergeChatComposerDraftText(
  existing: String?,
  incoming: String?,
): String? =
  when {
    existing.isNullOrEmpty() -> incoming?.takeIf(String::isNotEmpty)
    incoming.isNullOrEmpty() || incoming == existing -> existing
    else -> "$existing\n\n$incoming"
  }

/** Both drafts keep their people when [mergeChatComposerDraftText] joins them. */
private fun mergeChatHumanMentions(
  merged: String,
  existing: String?,
  existingMentions: List<ChatHumanMention>,
  incomingMentions: List<ChatHumanMention>,
): List<ChatHumanMention> {
  if (existing.isNullOrEmpty()) return incomingMentions
  if (merged == existing) return existingMentions
  val offset = existing.length + 2
  return (existingMentions + incomingMentions.map { it.copy(start = it.start + offset, end = it.end + offset) }).take(CHAT_MAX_HUMAN_MENTIONS)
}

internal fun ChatComposerOwner.matchesSession(
  gatewayStableId: String,
  agentId: String,
  sessionKey: String,
  mainSessionKey: String,
): Boolean {
  if (this.gatewayStableId != gatewayStableId) return false
  val canonicalMain = mainSessionKey.trim().ifEmpty { "main" }
  val ownerKey = this.sessionKey.trim().let { if (it == "main") canonicalMain else it }
  val deletedKey = sessionKey.trim().let { if (it == "main") canonicalMain else it }
  return ownerKey == deletedKey && (this.agentId == agentId || !routingVerified)
}

/** One-shot owner lease for picker and voice results; requestId distinguishes recordings. */
internal class ChatComposerMediaCheckpoint(
  var owner: ChatComposerOwner? = null,
  private var requestId: String? = null,
  private var mediaAuthorizationId: String? = null,
) {
  val activeRequestId: String? get() = requestId

  fun begin(
    owner: ChatComposerOwner,
    mediaAuthorizationId: String,
    requestId: String? = null,
  ) {
    this.owner = owner
    this.requestId = requestId
    this.mediaAuthorizationId = mediaAuthorizationId
  }

  fun consume(requestId: String? = null): ChatComposerMediaLease? {
    if (this.requestId != requestId || owner == null || mediaAuthorizationId == null) return null
    return clear()
  }

  fun clear(): ChatComposerMediaLease? {
    val lease =
      owner?.let { capturedOwner ->
        mediaAuthorizationId?.let { capturedAuthorizationId ->
          ChatComposerMediaLease(capturedOwner, capturedAuthorizationId)
        }
      }
    owner = null
    requestId = null
    mediaAuthorizationId = null
    return lease
  }

  companion object {
    val Saver =
      listSaver<ChatComposerMediaCheckpoint, String>(
        save = { checkpoint ->
          val capturedOwner = checkpoint.owner
          val capturedAuthorizationId = checkpoint.mediaAuthorizationId
          if (capturedOwner == null || capturedAuthorizationId == null) {
            emptyList()
          } else {
            capturedOwner.toCheckpointValues() + capturedAuthorizationId + checkpoint.requestId.orEmpty()
          }
        },
        restore = { values ->
          ChatComposerMediaCheckpoint(
            owner = chatComposerOwnerFromCheckpointValues(values.take(5)),
            mediaAuthorizationId = values.getOrNull(5),
            requestId = values.getOrNull(6)?.takeIf(String::isNotEmpty),
          )
        },
      )
  }
}

internal data class ChatComposerMediaLease(
  val owner: ChatComposerOwner,
  val authorizationId: String,
)

internal fun ChatComposerOwner.toCheckpointValues(): List<String> =
  listOf(
    if (gatewayStableId == null) "0" else "1",
    gatewayStableId.orEmpty(),
    agentId,
    sessionKey,
    if (routingVerified) "1" else "0",
  )

internal fun chatComposerOwnerFromCheckpointValues(values: List<String>): ChatComposerOwner? {
  if (values.size != 5) return null
  return ChatComposerOwner(
    gatewayStableId = values[1].takeIf { values[0] == "1" },
    agentId = values[2],
    sessionKey = values[3],
    routingVerified = values[4] == "1",
  )
}

internal fun shouldMigrateComposerDraft(
  previous: ChatComposerOwner?,
  current: ChatComposerOwner,
  mainSessionKey: String,
): Boolean {
  if (previous == null || previous == current) return false
  val canonicalMain = mainSessionKey.trim()
  val mainAliasResolved =
    previous.sessionKey == "main" &&
      canonicalMain != "main" &&
      current.sessionKey == canonicalMain
  val unboundGatewayClaimed = previous.gatewayStableId == null && current.gatewayStableId != null
  if (previous.gatewayStableId != current.gatewayStableId && !unboundGatewayClaimed) return false
  // Content captured before gateway startup belongs to the gateway the user subsequently
  // selects once routing is verified. Session identity still must match; an unverified agent
  // id is only a placeholder and cannot claim the draft for another gateway.
  if (unboundGatewayClaimed) {
    if (!current.routingVerified) return false
    if (previous.routingVerified && previous.agentId != current.agentId) return false
    return previous.sessionKey == current.sessionKey || mainAliasResolved
  }
  if (!previous.routingVerified && current.routingVerified) {
    return previous.sessionKey == current.sessionKey || mainAliasResolved
  }
  return previous.agentId == current.agentId && mainAliasResolved
}

internal fun mergeChatDraft(
  draft: ChatDraft?,
  currentInput: String,
  currentOwner: ChatComposerOwner? = null,
): String? {
  if (draft?.owner != null && draft.owner != currentOwner) return null
  val text = draft?.text?.takeIf(String::isNotBlank) ?: return null
  return when (draft.placement) {
    ChatDraftPlacement.Replace -> text
    ChatDraftPlacement.BeforeExisting -> text + currentInput
    ChatDraftPlacement.AfterExisting -> listOf(currentInput.trimEnd(), text).filter(String::isNotEmpty).joinToString("\n\n")
  }
}

/** Appends system shares so existing drafts stay first and queued shares remain FIFO. */
internal fun mergeSharedChatText(
  sharedText: String?,
  currentInput: String,
): String {
  val shared = sharedText?.trim()?.takeIf { it.isNotEmpty() } ?: return currentInput
  return if (currentInput.isEmpty()) shared else listOf(currentInput, shared).joinToString(separator = "\n\n")
}

internal data class StagedChatShare(
  val text: String?,
  val attachments: List<PendingAttachment>,
  val failedAttachmentCount: Int,
  val droppedAttachmentCount: Int,
  val unsupportedAttachmentCount: Int = 0,
  val unreadableMetadataCount: Int = 0,
)

internal const val CHAT_COMPOSER_MAX_ATTACHMENTS = 8

// Gateway chat attachments default to 20 MiB (images: 6 MiB); Android's outbox further caps audio/documents at 8 MiB.
internal const val CHAT_COMPOSER_MAX_AUDIO_DECODED_BYTES = OUTBOX_MAX_COMMAND_ATTACHMENT_BYTES
internal const val CHAT_COMPOSER_MAX_VIDEO_DECODED_BYTES = OUTBOX_MAX_VIDEO_COMMAND_ATTACHMENT_BYTES
internal const val CHAT_COMPOSER_MAX_DOCUMENT_DECODED_BYTES = OUTBOX_MAX_COMMAND_ATTACHMENT_BYTES
internal const val CHAT_COMPOSER_MAX_DECODED_ATTACHMENT_BYTES = CHAT_COMPOSER_MAX_VIDEO_DECODED_BYTES
internal val CHAT_COMPOSER_MAX_BASE64_CHARS = base64Budget(CHAT_COMPOSER_MAX_DECODED_ATTACHMENT_BYTES, CHAT_COMPOSER_MAX_ATTACHMENTS)
internal const val CHAT_COMPOSER_MAX_TOTAL_ATTACHMENTS = 24
internal const val CHAT_COMPOSER_MAX_TOTAL_DECODED_ATTACHMENT_BYTES = 60L * 1024L * 1024L
internal val CHAT_COMPOSER_MAX_TOTAL_BASE64_CHARS = base64Budget(CHAT_COMPOSER_MAX_TOTAL_DECODED_ATTACHMENT_BYTES, CHAT_COMPOSER_MAX_TOTAL_ATTACHMENTS)

private fun base64Budget(
  bytes: Long,
  count: Int,
): Long = ((bytes + 2L * count) / 3) * 4

internal data class ChatAttachmentAdmission(
  val accepted: List<PendingAttachment>,
  val omittedCount: Int,
)

internal fun admitChatAttachments(
  currentAttachments: List<PendingAttachment>,
  candidates: List<PendingAttachment>,
  maxAttachmentCount: Int = CHAT_COMPOSER_MAX_ATTACHMENTS,
  maxBase64Chars: Long = CHAT_COMPOSER_MAX_BASE64_CHARS,
  maxDecodedBytes: Long = CHAT_COMPOSER_MAX_DECODED_ATTACHMENT_BYTES,
  maxNonVideoBase64Chars: Long = base64Budget(OUTBOX_MAX_COMMAND_ATTACHMENT_BYTES, CHAT_COMPOSER_MAX_ATTACHMENTS),
  maxNonVideoDecodedBytes: Long = OUTBOX_MAX_COMMAND_ATTACHMENT_BYTES,
): ChatAttachmentAdmission {
  require(
    maxAttachmentCount >= 0 &&
      maxBase64Chars >= 0 &&
      maxDecodedBytes >= 0 &&
      maxNonVideoBase64Chars >= 0 &&
      maxNonVideoDecodedBytes >= 0,
  )
  val accepted = mutableListOf<PendingAttachment>()
  var base64Chars = currentAttachments.sumOf { it.base64.length.toLong() }
  var decodedBytes = currentAttachments.sumOf { decodedBase64ByteCount(it.base64) }
  val nonVideoAttachments = currentAttachments.filterNot { it.mimeType.startsWith("video/", ignoreCase = true) }
  var nonVideoBase64Chars = nonVideoAttachments.sumOf { it.base64.length.toLong() }
  var nonVideoDecodedBytes = nonVideoAttachments.sumOf { decodedBase64ByteCount(it.base64) }
  for (candidate in candidates) {
    val candidateBase64Chars = candidate.base64.length.toLong()
    val candidateDecodedBytes = decodedBase64ByteCount(candidate.base64)
    val candidateIsVideo = candidate.mimeType.startsWith("video/", ignoreCase = true)
    val withinKind = candidateDecodedBytes <= chatComposerAttachmentDecodedByteLimit(candidate.mimeType)
    val withinCount = currentAttachments.size + accepted.size < maxAttachmentCount
    val withinBase64 = candidateBase64Chars <= maxBase64Chars - base64Chars
    val withinDecoded = candidateDecodedBytes <= maxDecodedBytes - decodedBytes
    val withinNonVideoBase64 = candidateIsVideo || candidateBase64Chars <= maxNonVideoBase64Chars - nonVideoBase64Chars
    val withinNonVideoDecoded = candidateIsVideo || candidateDecodedBytes <= maxNonVideoDecodedBytes - nonVideoDecodedBytes
    if (withinKind && withinCount && withinBase64 && withinDecoded && withinNonVideoBase64 && withinNonVideoDecoded) {
      accepted += candidate
      base64Chars += candidateBase64Chars
      decodedBytes += candidateDecodedBytes
      if (!candidateIsVideo) {
        nonVideoBase64Chars += candidateBase64Chars
        nonVideoDecodedBytes += candidateDecodedBytes
      }
    }
  }
  return ChatAttachmentAdmission(accepted = accepted, omittedCount = candidates.size - accepted.size)
}

internal fun chatComposerAttachmentDecodedByteLimit(mimeType: String): Long =
  when {
    mimeType.startsWith("image/", ignoreCase = true) -> CHAT_COMPOSER_MAX_IMAGE_DECODED_BYTES
    mimeType.startsWith("audio/", ignoreCase = true) -> CHAT_COMPOSER_MAX_AUDIO_DECODED_BYTES
    mimeType.startsWith("video/", ignoreCase = true) -> CHAT_COMPOSER_MAX_VIDEO_DECODED_BYTES
    else -> CHAT_COMPOSER_MAX_DOCUMENT_DECODED_BYTES
  }

internal fun decodedBase64ByteCount(base64: String): Long {
  val padding =
    when {
      base64.endsWith("==") -> 2
      base64.endsWith('=') -> 1
      else -> 0
    }
  return ((base64.length.toLong() * 3) / 4 - padding).coerceAtLeast(0)
}

/** Loads a complete queue head before any part of it becomes visible in the composer. */
internal suspend fun stageChatShareDraft(
  draft: ChatShareDraft,
  loadAttachment: suspend (SharedAttachment) -> PendingAttachment,
): StagedChatShare {
  val attachments = mutableListOf<PendingAttachment>()
  var failedAttachmentCount = 0
  var droppedAttachmentCount = draft.droppedAttachmentCount
  var unsupportedAttachmentCount = draft.unsupportedAttachmentCount
  var unreadableMetadataCount = draft.unreadableMetadataCount
  for (sharedAttachment in draft.attachments) {
    try {
      val candidate = loadAttachment(sharedAttachment)
      val admission = admitChatAttachments(attachments, listOf(candidate))
      attachments += admission.accepted
      droppedAttachmentCount += admission.omittedCount
    } catch (error: CancellationException) {
      // Screen disposal must leave the queue head unacknowledged for the next ChatScreen.
      throw error
    } catch (_: AttachmentMetadataReadException) {
      failedAttachmentCount += 1
      unreadableMetadataCount += 1
    } catch (_: UnsupportedSharedAttachmentException) {
      droppedAttachmentCount += 1
      unsupportedAttachmentCount += 1
    } catch (_: Exception) {
      failedAttachmentCount += 1
    }
  }
  return StagedChatShare(
    text = draft.text,
    attachments = attachments,
    failedAttachmentCount = failedAttachmentCount,
    droppedAttachmentCount = droppedAttachmentCount,
    unsupportedAttachmentCount = unsupportedAttachmentCount,
    unreadableMetadataCount = unreadableMetadataCount,
  )
}

internal fun appendChatDictationTranscript(
  currentInput: String,
  transcript: String,
): String {
  val normalized = transcript.trim()
  if (normalized.isEmpty()) return currentInput
  return if (currentInput.isEmpty() || currentInput.last().isWhitespace()) currentInput + normalized else "$currentInput $normalized"
}

internal fun chatComposerSendEnabled(
  voiceNoteState: VoiceNoteRecorderState,
  talkActive: Boolean,
  hasContent: Boolean,
  shareStaging: Boolean,
  sendInFlight: Boolean = false,
  dictationActive: Boolean = false,
  modelUnavailable: Boolean = false,
  workspaceBlocked: Boolean = false,
): Boolean =
  !talkActive &&
    !workspaceBlocked &&
    !shareStaging &&
    !sendInFlight &&
    !dictationActive &&
    !modelUnavailable &&
    voiceNoteState !is VoiceNoteRecorderState.Recording &&
    voiceNoteState !is VoiceNoteRecorderState.Preparing &&
    hasContent
