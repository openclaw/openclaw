package ai.openclaw.app.gateway

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import okhttp3.Request
import java.io.IOException
import java.io.OutputStream
import java.util.Locale

internal class GatewayMediaTooLarge(
  val limitBytes: Long,
) : IOException("media exceeds $limitBytes bytes")

internal class GatewayMediaHttpFailure(
  val statusCode: Int,
) : IOException("media request failed with HTTP $statusCode")

internal data class GatewayMediaDownload(
  val mimeType: String?,
  val bytes: Long,
)

private const val DOWNLOAD_BUFFER_BYTES = 64 * 1024

/** Opens the destination once the media type is known; it is never called for a failed request. */
internal typealias GatewayMediaSink = (mimeType: String?) -> OutputStream

/**
 * Writes the loaded media to the sink without holding a streamed body in memory. [onProgress] receives
 * the bytes written so far and the declared total when the Gateway sent one.
 */
internal suspend fun GatewayLoadedMedia.copyTo(
  openSink: GatewayMediaSink,
  maximumBytes: Long,
  onProgress: (written: Long, total: Long?) -> Unit,
): GatewayMediaDownload =
  when (val media = this) {
    is GatewayLoadedMedia.Buffered -> copyBytesTo(media.bytes, media.mimeType, openSink, maximumBytes, onProgress)
    is GatewayLoadedMedia.Streaming -> media.streamTo(openSink, maximumBytes, onProgress)
  }

internal suspend fun copyBytesTo(
  bytes: ByteArray,
  mimeType: String?,
  openSink: GatewayMediaSink,
  maximumBytes: Long,
  onProgress: (written: Long, total: Long?) -> Unit,
): GatewayMediaDownload =
  withContext(Dispatchers.IO) {
    if (bytes.size.toLong() > maximumBytes) throw GatewayMediaTooLarge(maximumBytes)
    val resolvedMimeType = mimeType.mediaTypeOrNull()
    openSink(resolvedMimeType).use { sink ->
      var offset = 0
      while (offset < bytes.size) {
        currentCoroutineContext().ensureActive()
        val count = minOf(DOWNLOAD_BUFFER_BYTES, bytes.size - offset)
        sink.write(bytes, offset, count)
        offset += count
        onProgress(offset.toLong(), bytes.size.toLong())
      }
    }
    GatewayMediaDownload(resolvedMimeType, bytes.size.toLong())
  }

private suspend fun GatewayLoadedMedia.Streaming.streamTo(
  openSink: GatewayMediaSink,
  maximumBytes: Long,
  onProgress: (written: Long, total: Long?) -> Unit,
): GatewayMediaDownload {
  val attempts = listOf(headers) + fallbackHeaders
  attempts.dropLast(1).forEach { attempt ->
    try {
      return streamOnce(attempt, openSink, maximumBytes, onProgress)
    } catch (refused: GatewayMediaHttpFailure) {
      if (refused.statusCode != 401 && refused.statusCode != 403) throw refused
    }
  }
  return streamOnce(attempts.last(), openSink, maximumBytes, onProgress)
}

private suspend fun GatewayLoadedMedia.Streaming.streamOnce(
  requestHeaders: Map<String, String>,
  openSink: GatewayMediaSink,
  maximumBytes: Long,
  onProgress: (written: Long, total: Long?) -> Unit,
): GatewayMediaDownload =
  withContext(Dispatchers.IO) {
    val request =
      Request
        .Builder()
        .url(url)
        .apply { requestHeaders.forEach { (name, value) -> header(name, value) } }
        .build()
    val call = client.newCall(request)
    suspendCancellableCoroutine { continuation ->
      // Cancel the socket as well as the coroutine so a stalled body read stops promptly.
      continuation.invokeOnCancellation { call.cancel() }
      continuation.resumeWith(
        runCatching {
          call.execute().use { response ->
            if (!response.isSuccessful) throw GatewayMediaHttpFailure(response.code)
            val body = response.body
            val declared = body.contentLength().takeIf { it >= 0L }
            if (declared != null && declared > maximumBytes) throw GatewayMediaTooLarge(maximumBytes)
            val resolvedMimeType = response.header("Content-Type").mediaTypeOrNull() ?: mimeType.mediaTypeOrNull()
            val source = body.source()
            val buffer = ByteArray(DOWNLOAD_BUFFER_BYTES)
            var written = 0L
            openSink(resolvedMimeType).use { sink ->
              while (true) {
                val read = source.read(buffer, 0, buffer.size)
                if (read == -1) break
                written += read
                if (written > maximumBytes) throw GatewayMediaTooLarge(maximumBytes)
                sink.write(buffer, 0, read)
                onProgress(written, declared)
              }
            }
            GatewayMediaDownload(resolvedMimeType, written)
          }
        },
      )
    }
  }

private fun String?.mediaTypeOrNull(): String? =
  this
    ?.substringBefore(';')
    ?.trim()
    ?.lowercase(Locale.ROOT)
    ?.takeIf { it.contains('/') }
