package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.OutgoingAttachment
import ai.openclaw.app.chat.SessionEditorAttachment
import ai.openclaw.app.chat.VOICE_NOTE_MIME_TYPE
import ai.openclaw.app.chat.VoiceNoteRecording
import androidx.compose.runtime.mutableStateMapOf
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.util.Base64
import java.util.UUID

/** Local reading and resizing only; delivery starts after Send. */
enum class AttachmentPreparation { Ready, Preparing, Failed }

/** Attachment staged in a composer until the next chat.send call. */
data class PendingAttachment(
  val id: String,
  val fileName: String,
  val mimeType: String,
  val base64: String,
  val durationMs: Long? = null,
  val videoThumbnailBase64: String? = null,
  val preparation: AttachmentPreparation = AttachmentPreparation.Ready,
  /** Known before the payload is read, so a waiting item can already show what it is. */
  val declaredBytes: Long? = null,
  val previewUri: String? = null,
)

/** What a provider says about a file before its bytes are read. */
internal data class ChatAttachmentLabel(
  val fileName: String,
  val mimeType: String,
  val bytes: Long? = null,
  val previewUri: String? = null,
)

/** One picked, captured or shared file. [read] can run again on Retry; [release] runs once nothing needs the original. */
internal class ChatAttachmentSource(
  val describe: () -> ChatAttachmentLabel? = { null },
  val release: () -> Unit = {},
  val read: suspend () -> PendingAttachment,
)

/** Retrying cannot help a file that is over the limit. */
internal class AttachmentTooLargeException : IllegalStateException("attachment too large")

internal data class ChatComposerAttachmentMigration(
  val sources: Set<ChatComposerOwner>,
  val omittedCount: Int,
)

/** Heap storage accessed under ChatComposerStateStore's lock; payloads stay out of saved state. */
internal class ChatComposerAttachmentStore(
  private val maxTotalAttachmentCount: Int = CHAT_COMPOSER_MAX_TOTAL_ATTACHMENTS,
  private val maxTotalBase64Chars: Long = CHAT_COMPOSER_MAX_TOTAL_BASE64_CHARS,
  private val maxTotalDecodedBytes: Long = CHAT_COMPOSER_MAX_TOTAL_DECODED_ATTACHMENT_BYTES,
) {
  init {
    require(maxTotalAttachmentCount >= 0 && maxTotalBase64Chars >= 0 && maxTotalDecodedBytes >= 0)
  }

  private var importSequence = 0L
  private val importOwners = mutableStateMapOf<Long, ChatComposerOwner>()
  private val _attachments = MutableStateFlow<Map<ChatComposerOwner, List<PendingAttachment>>>(emptyMap())
  val attachments: StateFlow<Map<ChatComposerOwner, List<PendingAttachment>>> = _attachments.asStateFlow()

  fun replace(
    owner: ChatComposerOwner,
    candidates: List<PendingAttachment>,
  ): Int {
    val admission = admitWithAggregateLimit(owner = owner, current = emptyList(), candidates = candidates)
    replaceLocked(owner, admission.accepted)
    return admission.omittedCount
  }

  fun beginImport(owner: ChatComposerOwner): Long = (++importSequence).also { importOwners[it] = owner }

  fun isImporting(owner: ChatComposerOwner): Boolean = importOwners.containsValue(owner)

  fun hasPendingImport(owner: ChatComposerOwner): Boolean = isImporting(owner) || get(owner).any { it.preparation == AttachmentPreparation.Preparing }

  fun ownerOf(id: String): ChatComposerOwner? =
    _attachments.value.entries
      .firstOrNull { (_, items) -> items.any { it.id == id } }
      ?.key

  /** Settles one item in its place. Returns false when its payload no longer fits and the item was dropped. */
  fun settle(
    id: String,
    update: (PendingAttachment) -> PendingAttachment,
  ): Boolean {
    val owner = ownerOf(id) ?: return true
    val items = get(owner)
    val next = update(items.first { it.id == id })
    val siblings = items.filterNot { it.id == id }
    val fits = admitWithAggregateLimit(owner = owner, current = siblings, candidates = listOf(next)).omittedCount == 0
    replaceLocked(owner, if (fits) items.map { if (it.id == id) next else it } else siblings)
    return fits
  }

  fun completeImport(
    id: Long,
    candidates: List<PendingAttachment>,
  ): Pair<ChatComposerOwner, Int>? {
    val owner = importOwners[id] ?: return null
    val result = owner to add(owner, candidates)
    // Publish the payload before releasing the observable Send gate.
    importOwners.remove(id)
    return result
  }

  fun cancelImport(id: Long) {
    importOwners.remove(id)
  }

  fun remove(
    owner: ChatComposerOwner,
    ids: Set<String>,
  ) {
    if (ids.isEmpty()) return
    replaceLocked(owner, _attachments.value[owner].orEmpty().filterNot { it.id in ids })
  }

  fun removeOwners(matches: (ChatComposerOwner) -> Boolean) {
    importOwners.entries.removeAll { matches(it.value) }
    _attachments.value = _attachments.value.filterKeys { !matches(it) }
  }

  /** Resolves every parked alias and in-flight import, not only the visible composer. */
  fun migrateMatching(
    to: ChatComposerOwner,
    mainSessionKey: String,
  ): ChatComposerAttachmentMigration {
    val sources =
      (_attachments.value.keys + importOwners.values)
        .filterTo(linkedSetOf()) { source -> shouldMigrateComposerDraft(source, to, mainSessionKey) }
    val omitted = sources.sumOf { source -> migrateLocked(from = source, to = to) }
    return ChatComposerAttachmentMigration(sources = sources, omittedCount = omitted)
  }

  fun get(owner: ChatComposerOwner): List<PendingAttachment> = _attachments.value[owner].orEmpty()

  fun add(
    owner: ChatComposerOwner,
    candidates: List<PendingAttachment>,
  ): Int {
    val current = _attachments.value[owner].orEmpty()
    val admission = admitWithAggregateLimit(owner = owner, current = current, candidates = candidates)
    replaceLocked(owner, current + admission.accepted)
    return admission.omittedCount
  }

  private fun migrateLocked(
    from: ChatComposerOwner,
    to: ChatComposerOwner,
  ): Int {
    for ((id, owner) in importOwners.toMap()) {
      if (owner == from) importOwners[id] = to
    }
    val source = _attachments.value[from].orEmpty()
    if (source.isEmpty()) return 0
    val destination = _attachments.value[to].orEmpty()
    val admission = admitChatAttachments(currentAttachments = destination, candidates = source)
    var next = _attachments.value - from
    val merged = destination + admission.accepted
    next = if (merged.isEmpty()) next - to else next + (to to merged)
    _attachments.value = next
    return admission.omittedCount
  }

  private fun admitWithAggregateLimit(
    owner: ChatComposerOwner,
    current: List<PendingAttachment>,
    candidates: List<PendingAttachment>,
  ): ChatAttachmentAdmission {
    val otherAttachments =
      _attachments.value
        .asSequence()
        .filter { it.key != owner }
        .flatMap { it.value.asSequence() }
    var otherCount = 0
    var otherBase64Chars = 0L
    var otherDecodedBytes = 0L
    for (attachment in otherAttachments) {
      otherCount += 1
      otherBase64Chars += attachment.base64.length.toLong()
      otherDecodedBytes += decodedBase64ByteCount(attachment.base64)
    }
    return admitChatAttachments(
      currentAttachments = current,
      candidates = candidates,
      maxAttachmentCount = minOf(CHAT_COMPOSER_MAX_ATTACHMENTS, (maxTotalAttachmentCount - otherCount).coerceAtLeast(0)),
      maxBase64Chars = minOf(CHAT_COMPOSER_MAX_BASE64_CHARS, (maxTotalBase64Chars - otherBase64Chars).coerceAtLeast(0)),
      maxDecodedBytes = minOf(CHAT_COMPOSER_MAX_DECODED_ATTACHMENT_BYTES, (maxTotalDecodedBytes - otherDecodedBytes).coerceAtLeast(0)),
    )
  }

  private fun replaceLocked(
    owner: ChatComposerOwner,
    next: List<PendingAttachment>,
  ) {
    _attachments.value = if (next.isEmpty()) _attachments.value - owner else _attachments.value + (owner to next)
  }
}

internal fun PendingAttachment.toOutgoingAttachment(): OutgoingAttachment =
  OutgoingAttachment(
    type = attachmentTypeForMimeType(mimeType),
    mimeType = mimeType,
    fileName = fileName,
    base64 = base64,
    durationMs = durationMs,
  )

internal fun List<SessionEditorAttachment>.toPendingAttachments(): List<PendingAttachment> =
  mapIndexed { index, attachment ->
    PendingAttachment(
      id = "restored:${UUID.randomUUID()}",
      fileName = attachment.fileName ?: "${if (attachment.mimeType.startsWith("image/", ignoreCase = true)) "image" else "attachment"}-${index + 1}",
      mimeType = attachment.mimeType,
      base64 = attachment.data,
    )
  }

internal fun attachmentTypeForMimeType(mimeType: String): String =
  when {
    mimeType.startsWith("audio/") -> "audio"
    mimeType.startsWith("video/") -> "video"
    mimeType.startsWith("image/") -> "image"
    else -> "file"
  }

internal fun stageVoiceNoteAttachment(recording: VoiceNoteRecording): PendingAttachment =
  try {
    PendingAttachment(
      id = recording.file.absolutePath + "#" + recording.durationMs,
      fileName = recording.file.name,
      mimeType = VOICE_NOTE_MIME_TYPE,
      base64 = Base64.getEncoder().encodeToString(recording.file.readBytes()),
      durationMs = recording.durationMs,
    )
  } finally {
    recording.file.delete()
  }

internal fun formatVoiceNoteDuration(durationMs: Long): String {
  val totalSeconds = durationMs.coerceAtLeast(0L) / 1_000L
  val minutes = totalSeconds / 60L
  val seconds = totalSeconds % 60L
  return "$minutes:${seconds.toString().padStart(2, '0')}"
}
