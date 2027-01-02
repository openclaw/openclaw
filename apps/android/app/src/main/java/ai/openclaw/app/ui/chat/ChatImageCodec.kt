package ai.openclaw.app.ui.chat

import ai.openclaw.app.AttachmentMetadataReadException
import ai.openclaw.app.SharedAttachment
import ai.openclaw.app.SharedAttachmentKind
import ai.openclaw.app.UnsupportedSharedAttachmentException
import ai.openclaw.app.chat.CHAT_COMPOSER_MAX_IMAGE_DECODED_BYTES
import ai.openclaw.app.chat.CHAT_IMAGE_MAX_BASE64_CHARS
import ai.openclaw.app.chat.runCatchingCancellable
import ai.openclaw.app.node.JpegSizeLimiter
import ai.openclaw.app.sharedAttachmentDisplayName
import ai.openclaw.app.sharedAttachmentKindForMimeType
import ai.openclaw.app.sharedAttachmentMimeTypeForAdmission
import ai.openclaw.app.sharedAttachmentNameOrNull
import ai.openclaw.app.takeUtf16Safe
import ai.openclaw.app.ui.image.imageSampleSize
import android.content.ContentResolver
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.provider.OpenableColumns
import android.util.Base64
import android.util.LruCache
import androidx.core.graphics.scale
import kotlinx.coroutines.CancellationException
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.InputStream
import kotlin.math.max
import kotlin.math.roundToInt

private const val CHAT_ATTACHMENT_MAX_WIDTH = 1600
private const val CHAT_ATTACHMENT_START_QUALITY = 85
internal const val CHAT_DECODE_MAX_DIMENSION = 1600
private const val CHAT_IMAGE_CACHE_BYTES = 16 * 1024 * 1024
private const val VIDEO_THUMBNAIL_MAX_DIMENSION = 192
private const val VIDEO_THUMBNAIL_QUALITY = 72

private val decodedBitmapCache =
  object : LruCache<String, Bitmap>(CHAT_IMAGE_CACHE_BYTES) {
    override fun sizeOf(
      key: String,
      value: Bitmap,
    ): Int = value.byteCount.coerceAtLeast(1)
  }

internal fun loadPickedMediaOrDocumentAttachment(
  resolver: ContentResolver,
  uri: Uri,
): PendingAttachment = loadProviderAttachment(resolver, uri, shared = null)

internal fun pickedAttachmentSource(
  resolver: ContentResolver,
  uri: Uri,
  release: () -> Unit = {},
): ChatAttachmentSource =
  ChatAttachmentSource(
    describe = { describePickedAttachment(resolver, uri) },
    release = release,
    read = { loadPickedMediaOrDocumentAttachment(resolver, uri) },
  )

internal fun sharedAttachmentSource(
  resolver: ContentResolver,
  attachment: SharedAttachment,
): ChatAttachmentSource =
  ChatAttachmentSource(
    describe = {
      ChatAttachmentLabel(
        fileName = sharedAttachmentNameOrNull(attachment.uri) { sharedAttachmentDisplayName(resolver, it) }.orEmpty(),
        mimeType = attachment.mimeType,
        bytes = declaredAttachmentBytes(resolver, attachment.uri),
        previewUri = if (attachment.kind == SharedAttachmentKind.Image) attachment.uri.toString() else null,
      )
    },
    read = {
      try {
        loadSharedAttachment(resolver, attachment)
      } catch (err: AttachmentMetadataReadException) {
        when (val cause = err.cause) {
          null -> throw UnsupportedSharedAttachmentException()
          is SecurityException -> throw cause
          else -> throw IllegalStateException(err)
        }
      }
    },
  )

/** Names a picked file without opening it. Unsupported types are refused here, before anything is staged. */
internal fun describePickedAttachment(
  resolver: ContentResolver,
  uri: Uri,
): ChatAttachmentLabel {
  val mimeType =
    sharedAttachmentMimeTypeForAdmission(resolver.getType(uri), null) { sharedAttachmentDisplayName(resolver, uri) }
      ?: throw UnsupportedSharedAttachmentException()
  val kind = sharedAttachmentKindForMimeType(mimeType) ?: throw UnsupportedSharedAttachmentException()
  return ChatAttachmentLabel(
    fileName = sharedAttachmentFileName(resolver, uri),
    mimeType = mimeType,
    bytes = declaredAttachmentBytes(resolver, uri),
    previewUri = if (kind == SharedAttachmentKind.Image) uri.toString() else null,
  )
}

/** Revalidates provider MIME metadata while the sender grant is live, then loads bounded bytes. */
internal fun loadSharedAttachment(
  resolver: ContentResolver,
  attachment: SharedAttachment,
): PendingAttachment = loadProviderAttachment(resolver, attachment.uri, shared = attachment)

private fun loadProviderAttachment(
  resolver: ContentResolver,
  uri: Uri,
  shared: SharedAttachment?,
): PendingAttachment {
  val mimeType =
    sharedAttachmentMimeTypeForAdmission(resolver.getType(uri), shared?.mimeType) { sharedAttachmentDisplayName(resolver, uri) }
      ?: throw UnsupportedSharedAttachmentException()
  val kind = sharedAttachmentKindForMimeType(mimeType) ?: throw UnsupportedSharedAttachmentException()
  check(shared?.kind == null || (kind == shared.kind && mimeType == shared.mimeType)) { "attachment type changed" }
  if (kind == SharedAttachmentKind.Image) return loadSizedImageAttachment(resolver, uri)

  val maxBytes = chatComposerAttachmentDecodedByteLimit(mimeType)
  val bytes = readBoundedAttachmentBytes(resolver, uri, maxBytes)
  return PendingAttachment(
    id = uri.toString() + "#" + System.currentTimeMillis(),
    fileName = sharedAttachmentFileName(resolver, uri),
    mimeType = mimeType,
    base64 = Base64.encodeToString(bytes, Base64.NO_WRAP),
    videoThumbnailBase64 =
      if (kind == SharedAttachmentKind.Video) loadVideoThumbnailBase64(resolver, uri) else null,
  )
}

/** Thumbnail extraction is presentation-only; an unsupported container still stages as a video. */
private fun loadVideoThumbnailBase64(
  resolver: ContentResolver,
  uri: Uri,
): String? =
  runCatching {
    val retriever = MediaMetadataRetriever()
    try {
      resolver.openAssetFileDescriptor(uri, "r")?.use { descriptor ->
        if (descriptor.declaredLength >= 0L) {
          retriever.setDataSource(descriptor.fileDescriptor, descriptor.startOffset, descriptor.declaredLength)
        } else {
          retriever.setDataSource(descriptor.fileDescriptor)
        }
      } ?: return@runCatching null
      val frame = retriever.getFrameAtTime(-1L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC) ?: return@runCatching null
      try {
        val preview = frame.scaleToMaxDimension(VIDEO_THUMBNAIL_MAX_DIMENSION)
        try {
          val output = ByteArrayOutputStream()
          if (!preview.compress(Bitmap.CompressFormat.JPEG, VIDEO_THUMBNAIL_QUALITY, output)) return@runCatching null
          Base64.encodeToString(output.toByteArray(), Base64.NO_WRAP)
        } finally {
          if (preview !== frame) preview.recycle()
        }
      } finally {
        frame.recycle()
      }
    } finally {
      retriever.release()
    }
  }.getOrNull()

private fun declaredAttachmentBytes(
  resolver: ContentResolver,
  uri: Uri,
): Long? =
  runCatchingCancellable {
    resolver.query(uri, arrayOf(OpenableColumns.SIZE), null, null, null)?.use { cursor ->
      val index = cursor.getColumnIndex(OpenableColumns.SIZE)
      if (index >= 0 && cursor.moveToFirst() && !cursor.isNull(index)) cursor.getLong(index) else null
    }
  }.getOrNull()

private fun readBoundedAttachmentBytes(
  resolver: ContentResolver,
  uri: Uri,
  maxBytes: Long,
): ByteArray {
  val declaredSize = declaredAttachmentBytes(resolver, uri)
  if (declaredSize != null && declaredSize > maxBytes) throw AttachmentTooLargeException()
  val output = ByteArrayOutputStream()
  resolver.openInputStream(uri).use { input ->
    requireNotNull(input) { "attachment unavailable" }
    val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
    var total = 0L
    while (true) {
      val count = input.read(buffer)
      if (count < 0) break
      total += count
      if (total > maxBytes) throw AttachmentTooLargeException()
      output.write(buffer, 0, count)
    }
  }
  return output.toByteArray()
}

private fun sharedAttachmentFileName(
  resolver: ContentResolver,
  uri: Uri,
): String {
  val displayName =
    try {
      sharedAttachmentDisplayName(resolver, uri)
    } catch (error: CancellationException) {
      throw error
    } catch (_: Exception) {
      null
    }
  val raw = displayName ?: uri.lastPathSegment?.substringAfterLast('/') ?: "attachment"
  return raw
    .replace(Regex("[\\p{Cc}/\\\\]"), "_")
    .trim()
    .takeUtf16Safe(128)
    .ifEmpty { "attachment" }
}

/** Loads a picked image URI into the bounded JPEG attachment shape sent to chat. */
internal fun loadSizedImageAttachment(
  resolver: ContentResolver,
  uri: Uri,
): PendingAttachment {
  val fileName = normalizeAttachmentFileName(sharedAttachmentFileName(resolver, uri))
  val oriented =
    decodeOrientedBitmap(CHAT_ATTACHMENT_MAX_WIDTH, Bitmap.Config.ARGB_8888) { checkNotNull(resolver.openInputStream(uri)) { "attachment unavailable" } }
      ?: throw UnsupportedSharedAttachmentException()
  val bitmap =
    oriented.scaleToMaxDimension(CHAT_ATTACHMENT_MAX_WIDTH).also { scaled ->
      if (scaled !== oriented) oriented.recycle()
    }
  val maxBytes = (CHAT_IMAGE_MAX_BASE64_CHARS / 4) * 3
  // Reuse the node JPEG limiter so chat attachments and node photo payloads
  // stay within the same gateway frame budget.
  val encoded =
    try {
      JpegSizeLimiter.compressToLimit(
        bitmap = bitmap,
        startQuality = CHAT_ATTACHMENT_START_QUALITY,
        maxBytes = maxBytes,
        minSize = 240,
        errorMessage = "attachment encode failed",
      )
    } finally {
      bitmap.recycle()
    }
  val base64 = Base64.encodeToString(encoded.bytes, Base64.NO_WRAP)
  return PendingAttachment(
    id = uri.toString() + "#" + System.currentTimeMillis().toString(),
    fileName = fileName,
    mimeType = "image/jpeg",
    base64 = base64,
  )
}

/** Incoming inline data and locally admitted composer images have different byte contracts. */
internal enum class Base64ImageSource(
  val maxBase64Chars: Long,
) {
  Inline(CHAT_IMAGE_MAX_BASE64_CHARS.toLong()),
  Composer(((CHAT_COMPOSER_MAX_IMAGE_DECODED_BYTES + 2) / 3) * 4),
}

/** Decodes chat image payloads into display-sized bitmaps with an LRU cache. */
internal fun decodeBase64Bitmap(
  base64: String,
  maxDimension: Int = CHAT_DECODE_MAX_DIMENSION,
  source: Base64ImageSource = Base64ImageSource.Inline,
): Bitmap? {
  if (base64.length > source.maxBase64Chars) return null
  val bytes = Base64.decode(base64, Base64.DEFAULT)
  return decodeImageBytes(bytes, maxDimension)
}

/** Decodes already-authorized image bytes without base64 expansion. */
internal fun decodeImageBytes(
  bytes: ByteArray,
  maxDimension: Int = CHAT_DECODE_MAX_DIMENSION,
): Bitmap? {
  if (bytes.isEmpty() || bytes.size > 12 * 1024 * 1024) return null
  val cacheKey = "$maxDimension:${bytes.size}:${bytes.contentHashCode()}"
  decodedBitmapCache.get(cacheKey)?.let { return it }

  val bitmap = decodeOrientedBitmap(maxDimension, Bitmap.Config.RGB_565) { ByteArrayInputStream(bytes) } ?: return null
  decodedBitmapCache.put(cacheKey, bitmap)
  return bitmap
}

/** Normalizes arbitrary picked-image names to the JPEG file name sent upstream. */
internal fun normalizeAttachmentFileName(raw: String): String {
  val trimmed = raw.trim()
  if (trimmed.isEmpty()) return "image.jpg"
  val stem = trimmed.substringBeforeLast('.', missingDelimiterValue = trimmed).ifEmpty { "image" }
  return "$stem.jpg"
}

private fun decodeOrientedBitmap(
  maxDimension: Int,
  config: Bitmap.Config,
  open: () -> InputStream?,
): Bitmap? {
  val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
  open()?.use { BitmapFactory.decodeStream(it, null, bounds) }
  if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
  val decoded =
    open()?.use { input ->
      BitmapFactory.decodeStream(
        input,
        null,
        BitmapFactory.Options().apply {
          inSampleSize = imageSampleSize(bounds.outWidth, bounds.outHeight, maxDimension, maxSample = 64)
          inPreferredConfig = config
        },
      )
    } ?: return null
  return JpegSizeLimiter.normalizeOrientation(decoded, JpegSizeLimiter.readOrientation(open))
}

private fun Bitmap.scaleToMaxDimension(maxDimension: Int): Bitmap {
  val longestEdge = max(width, height)
  if (longestEdge <= maxDimension) return this
  val factor = maxDimension.toDouble() / longestEdge.toDouble()
  return scale(max(1, (width * factor).roundToInt()), max(1, (height * factor).roundToInt()), true)
}
