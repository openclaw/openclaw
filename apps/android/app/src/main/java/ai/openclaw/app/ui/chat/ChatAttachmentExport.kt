package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.chat.imageLoadKey
import ai.openclaw.app.gateway.GatewayMediaHttpFailure
import ai.openclaw.app.gateway.GatewayMediaKind
import ai.openclaw.app.gateway.GatewayMediaTooLarge
import ai.openclaw.app.gateway.GatewayRequestRejected
import ai.openclaw.app.takeUtf8Bytes
import android.system.ErrnoException
import android.system.OsConstants
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import okio.ByteString.Companion.encodeUtf8
import java.io.IOException
import java.util.Locale

internal sealed interface ChatExportSource {
  data class Artifact(
    val artifactId: String,
    val kind: GatewayMediaKind,
  ) : ChatExportSource

  data class Image(
    val loadKey: String,
  ) : ChatExportSource

  data class Inline(
    val base64: String,
  ) : ChatExportSource

  data class SessionFile(
    val path: String,
  ) : ChatExportSource
}

/** One chat attachment the app can fetch, with the name and type its file will carry. */
internal data class ChatAttachmentDescriptor(
  val key: String,
  val fileName: String,
  val mimeType: String,
  val source: ChatExportSource,
)

internal const val CHAT_ATTACHMENT_FILE_NAME_MAX_BYTES = 180
internal const val CHAT_ATTACHMENT_FALLBACK_MIME_TYPE = "application/octet-stream"

/** Parts without a Gateway artifact or inline bytes cannot be fetched and offer no actions. */
internal fun ChatMessageContent.toAttachmentDescriptor(): ChatAttachmentDescriptor? {
  val source: ChatExportSource
  val key: String
  val stem: String
  when {
    (type == "image" || type == "file") && !base64.isNullOrBlank() -> {
      source = ChatExportSource.Inline(base64)
      key = "inline:${base64.encodeUtf8().sha256().hex()}:${attachmentName().orEmpty()}"
      stem = if (type == "image") "image" else "attachment"
    }

    type == "image" -> {
      val loadKey = imageLoadKey() ?: return null
      source = ChatExportSource.Image(loadKey)
      key = "image:$loadKey"
      stem = "image"
    }

    isAudioAttachment() || isVideoAttachment() || type == "file" -> {
      val loadKey = if (type == "file") imageLoadKey() else artifactId
      val artifact = loadKey?.trim()?.takeIf(String::isNotEmpty) ?: return null
      val kind =
        when {
          isAudioAttachment() -> GatewayMediaKind.Audio
          isVideoAttachment() -> GatewayMediaKind.Video
          else -> GatewayMediaKind.File
        }
      source = ChatExportSource.Artifact(artifact, kind)
      key = "artifact:$artifact"
      stem =
        when (kind) {
          GatewayMediaKind.Audio -> "audio"
          GatewayMediaKind.Video -> "video"
          else -> "attachment"
        }
    }

    else -> {
      return null
    }
  }
  val name = attachmentName()
  val mimeType = chatAttachmentMimeType(mimeType, name)
  return ChatAttachmentDescriptor(
    key = key,
    fileName = chatAttachmentFileName(name, mimeType, stem),
    mimeType = mimeType,
    source = source,
  )
}

/** The Gateway sends the file name of a photo from the agent as its description. */
internal fun ChatMessageContent.attachmentName(): String? =
  fileName?.takeIf(String::isNotBlank)
    ?: alt?.takeIf { type == "image" && fileExtension(it)?.let(MIME_TYPE_BY_EXTENSION::get)?.startsWith("image/") == true }

/** Distinct attachments in message order; the same artifact shown twice is offered once. */
internal fun List<ChatMessageContent>.toAttachmentDescriptors(): List<ChatAttachmentDescriptor> = mapNotNull { it.toAttachmentDescriptor() }.distinctBy { it.key }

/** Lowercase `type/subtype` without parameters, or the declared name's type, or a generic binary type. */
internal fun chatAttachmentMimeType(
  declared: String?,
  fileName: String?,
): String {
  val cleaned = declared?.substringBefore(';')?.trim()?.lowercase(Locale.ROOT)
  if (cleaned != null && MIME_TYPE_PATTERN.matches(cleaned) && cleaned != CHAT_ATTACHMENT_FALLBACK_MIME_TYPE) return cleaned
  val byName = fileName?.let(::fileExtension)?.let(MIME_TYPE_BY_EXTENSION::get)
  return byName ?: cleaned?.takeIf { MIME_TYPE_PATTERN.matches(it) } ?: CHAT_ATTACHMENT_FALLBACK_MIME_TYPE
}

/**
 * A single safe path segment that keeps the original name, adds the extension the MIME type implies
 * when the name has none, and shortens only the stem so the extension survives.
 */
internal fun chatAttachmentFileName(
  rawName: String?,
  mimeType: String,
  fallbackStem: String,
): String {
  val segment =
    rawName
      .orEmpty()
      .replace('\\', '/')
      .substringAfterLast('/')
      .filterNot { it.isISOControl() }
      .map { if (it in RESERVED_FILE_NAME_CHARACTERS) '_' else it }
      .joinToString("")
      .trim()
      .trimEnd('.', ' ')
  val usable = segment.takeUnless { it.isEmpty() || it.all { character -> character == '.' } } ?: fallbackStem
  val existing = fileExtension(usable)
  val extension = existing ?: EXTENSION_BY_MIME_TYPE[mimeType]
  val stem = if (existing != null) usable.dropLast(existing.length + 1) else usable
  val suffix = extension?.let { ".$it" }.orEmpty()
  val keptStem = stem.takeUtf8Bytes((CHAT_ATTACHMENT_FILE_NAME_MAX_BYTES - suffix.toByteArray().size).coerceAtLeast(1)).trimEnd('.', ' ')
  return (keptStem.ifEmpty { fallbackStem }) + suffix
}

/** `name.ext` becomes `name (1).ext`, `name (2).ext`, … until [isTaken] reports a free name. */
internal fun uniqueDownloadName(
  fileName: String,
  isTaken: (String) -> Boolean,
): String {
  if (!isTaken(fileName)) return fileName
  val extension = fileExtension(fileName)
  val stem = if (extension != null) fileName.dropLast(extension.length + 1) else fileName
  val suffix = extension?.let { ".$it" }.orEmpty()
  for (copy in 1..MAX_NAME_COPIES) {
    val candidate = "$stem ($copy)$suffix"
    if (!isTaken(candidate)) return candidate
  }
  return "$stem (${System.nanoTime()})$suffix"
}

private fun fileExtension(name: String): String? {
  val dot = name.lastIndexOf('.')
  if (dot <= 0 || dot == name.lastIndex) return null
  return name.substring(dot + 1).takeIf { it.length <= 8 && it.all(Char::isLetterOrDigit) }?.lowercase(Locale.ROOT)
}

private const val MAX_NAME_COPIES = 999
private val MIME_TYPE_PATTERN = Regex("^[a-z0-9][a-z0-9!#$&^_.+-]*/[a-z0-9][a-z0-9!#$&^_.+-]*$")
private const val RESERVED_FILE_NAME_CHARACTERS = ":*?\"<>|"

private val EXTENSION_BY_MIME_TYPE =
  mapOf(
    "application/json" to "json",
    "application/msword" to "doc",
    "application/pdf" to "pdf",
    "application/rtf" to "rtf",
    "application/vnd.ms-excel" to "xls",
    "application/vnd.ms-powerpoint" to "ppt",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation" to "pptx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" to "xlsx",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document" to "docx",
    "application/x-tar" to "tar",
    "application/xml" to "xml",
    "application/zip" to "zip",
    "application/gzip" to "gz",
    "audio/aac" to "aac",
    "audio/flac" to "flac",
    "audio/mp4" to "m4a",
    "audio/mpeg" to "mp3",
    "audio/ogg" to "ogg",
    "audio/opus" to "opus",
    "audio/wav" to "wav",
    "audio/webm" to "weba",
    "audio/x-m4a" to "m4a",
    "audio/x-wav" to "wav",
    "image/avif" to "avif",
    "image/gif" to "gif",
    "image/heic" to "heic",
    "image/jpeg" to "jpg",
    "image/png" to "png",
    "image/svg+xml" to "svg",
    "image/webp" to "webp",
    "text/csv" to "csv",
    "text/html" to "html",
    "text/markdown" to "md",
    "text/plain" to "txt",
    "video/3gpp" to "3gp",
    "video/mp4" to "mp4",
    "video/mpeg" to "mpeg",
    "video/ogg" to "ogv",
    "video/quicktime" to "mov",
    "video/webm" to "webm",
    "video/x-matroska" to "mkv",
  )

private val MIME_TYPE_BY_EXTENSION =
  EXTENSION_BY_MIME_TYPE.entries.groupBy({ it.value }, { it.key }).mapValues { it.value.first() } +
    mapOf("jpeg" to "image/jpeg", "m4v" to "video/mp4", "mpg" to "video/mpeg", "log" to "text/plain")

internal enum class ChatAttachmentAction { Save, Share, Open }

internal enum class ChatAttachmentFailure {
  NotConnected,
  Network,
  AccessRevoked,
  Unavailable,
  TooLarge,
  NoSpace,
  StorageUnavailable,
  NoViewer,
  NoShareTarget,
}

/** Result of a fetch that produced an empty answer (no connection, wrong media type, or a refused route). */
internal class ChatAttachmentUnavailable(
  val connected: Boolean,
) : IOException("attachment unavailable")

/** The device refused to create or open the destination file. */
internal class ChatAttachmentStorageException(
  message: String,
) : IOException(message)

internal fun chatAttachmentFailure(error: Throwable): ChatAttachmentFailure {
  generateSequence(error) { it.cause }.take(6).forEach { cause ->
    when (cause) {
      is ChatAttachmentUnavailable -> {
        return if (cause.connected) ChatAttachmentFailure.Unavailable else ChatAttachmentFailure.NotConnected
      }

      is GatewayMediaTooLarge -> {
        return ChatAttachmentFailure.TooLarge
      }

      is ChatAttachmentStorageException -> {
        return ChatAttachmentFailure.StorageUnavailable
      }

      is GatewayMediaHttpFailure -> {
        return when (cause.statusCode) {
          401, 403 -> ChatAttachmentFailure.AccessRevoked
          404, 410 -> ChatAttachmentFailure.Unavailable
          413 -> ChatAttachmentFailure.TooLarge
          else -> ChatAttachmentFailure.Network
        }
      }

      is GatewayRequestRejected -> {
        return gatewayRejectionFailure(cause)
      }

      is ErrnoException -> {
        if (cause.errno == OsConstants.ENOSPC) return ChatAttachmentFailure.NoSpace
      }

      is IOException -> {
        if (cause.message?.contains("No space left", ignoreCase = true) == true) return ChatAttachmentFailure.NoSpace
      }
    }
  }
  return ChatAttachmentFailure.Network
}

private fun gatewayRejectionFailure(rejection: GatewayRequestRejected): ChatAttachmentFailure {
  val error = rejection.gatewayError
  val message = error.message.lowercase(Locale.ROOT)
  return when {
    error.code == "FORBIDDEN" || error.code == "UNAUTHORIZED" || error.details?.code == "MISSING_SCOPE" || error.missingScope() != null -> ChatAttachmentFailure.AccessRevoked
    "too large" in message -> ChatAttachmentFailure.TooLarge
    "not found" in message || "expired" in message || "unsupported" in message -> ChatAttachmentFailure.Unavailable
    else -> ChatAttachmentFailure.Network
  }
}

internal sealed interface ChatAttachmentTransfer {
  /** [totalBytes] is null until the Gateway declares a length. */
  data class Active(
    val action: ChatAttachmentAction,
    val writtenBytes: Long = 0L,
    val totalBytes: Long? = null,
  ) : ChatAttachmentTransfer {
    val fraction: Float? get() = totalBytes?.takeIf { it > 0L }?.let { (writtenBytes.toFloat() / it).coerceIn(0f, 1f) }
  }

  /** The bytes are in the app cache and ready to open or share. */
  data object Staged : ChatAttachmentTransfer

  data class Saved(
    val uri: String,
    val displayName: String,
    val mimeType: String,
  ) : ChatAttachmentTransfer

  data class Failed(
    val action: ChatAttachmentAction,
    val failure: ChatAttachmentFailure,
    val shareKeys: List<String> = emptyList(),
  ) : ChatAttachmentTransfer
}

/** Per-attachment transfer state; an attachment without an entry is idle. */
internal class ChatAttachmentTransfers {
  private val state = MutableStateFlow<Map<String, ChatAttachmentTransfer>>(emptyMap())
  val transfers: StateFlow<Map<String, ChatAttachmentTransfer>> = state.asStateFlow()

  /** Returns false when this attachment is already transferring, so a second tap changes nothing. */
  fun begin(
    key: String,
    action: ChatAttachmentAction,
  ): Boolean {
    var started = false
    state.update { current ->
      started = current[key] !is ChatAttachmentTransfer.Active
      if (started) current + (key to ChatAttachmentTransfer.Active(action)) else current
    }
    return started
  }

  fun progress(
    key: String,
    writtenBytes: Long,
    totalBytes: Long?,
  ) = state.update { current ->
    val active = current[key] as? ChatAttachmentTransfer.Active ?: return@update current
    current + (key to active.copy(writtenBytes = writtenBytes, totalBytes = totalBytes))
  }

  fun staged(key: String) = state.update { it + (key to ChatAttachmentTransfer.Staged) }

  /** Reusing a cached copy must not hide a transfer that is still running for the same attachment. */
  fun stagedIfIdle(key: String) = state.update { current -> if (current[key] is ChatAttachmentTransfer.Active) current else current + (key to ChatAttachmentTransfer.Staged) }

  fun saved(
    key: String,
    saved: ChatAttachmentTransfer.Saved,
  ) = state.update { it + (key to saved) }

  fun failed(
    key: String,
    action: ChatAttachmentAction,
    failure: ChatAttachmentFailure,
    shareKeys: List<String> = emptyList(),
  ) = state.update { it + (key to ChatAttachmentTransfer.Failed(action, failure, shareKeys)) }

  /** A cancelled transfer leaves nothing behind except a previously staged copy, which stays usable. */
  fun cancelled(
    key: String,
    staged: Boolean,
  ) = state.update { current ->
    if (current[key] !is ChatAttachmentTransfer.Active) {
      current
    } else if (staged) {
      current + (key to ChatAttachmentTransfer.Staged)
    } else {
      current - key
    }
  }
}
