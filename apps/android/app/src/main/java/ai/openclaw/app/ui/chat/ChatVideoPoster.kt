package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.gateway.GatewayLoadedMedia
import ai.openclaw.app.gateway.GatewayMediaKind
import android.content.Context
import android.media.MediaDataSource
import android.media.MediaMetadataRetriever
import android.util.LruCache
import androidx.annotation.OptIn
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.core.net.toUri
import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

internal data class ChatVideoPoster(
  val frame: ImageBitmap,
  val durationMs: Long,
)

private const val POSTER_CACHE_BYTES = 16 * 1024 * 1024
private const val POSTER_READ_LIMIT_BYTES = 16L * 1024L * 1024L
private const val POSTER_MAX_DIMENSION = 960

private val posterReads = Mutex()
private val posters =
  object : LruCache<String, ChatVideoPoster>(POSTER_CACHE_BYTES) {
    override fun sizeOf(
      key: String,
      value: ChatVideoPoster,
    ): Int = value.frame.asAndroidBitmap().allocationByteCount
  }

@Composable
internal fun rememberChatVideoPoster(
  content: ChatMessageContent,
  resolverReady: Boolean,
  loadMedia: suspend (String, GatewayMediaKind, Boolean) -> GatewayLoadedMedia?,
): ChatVideoPoster? {
  val context = LocalContext.current
  val artifactId = content.artifactId
  var poster by remember(artifactId) { mutableStateOf(artifactId?.let(posters::get)) }
  LaunchedEffect(artifactId, resolverReady) {
    if (artifactId == null || poster != null || !resolverReady || content.playback == "transcode") return@LaunchedEffect
    poster =
      posterReads.withLock {
        posters.get(artifactId) ?: loadChatVideoPoster(context) { loadMedia(artifactId, GatewayMediaKind.Video, false) }
          ?.also { posters.put(artifactId, it) }
      }
  }
  return poster
}

@OptIn(UnstableApi::class)
private suspend fun loadChatVideoPoster(
  context: Context,
  loadMedia: suspend () -> GatewayLoadedMedia?,
): ChatVideoPoster? =
  try {
    prepareMediaSource(context, loadMedia() ?: return null)?.let { prepared ->
      val source = ChatPosterDataSource(prepared.dataSourceFactory, prepared.uri)
      coroutineScope {
        val read = async(Dispatchers.IO) { readChatVideoPoster(source) }
        try {
          read.await()
        } finally {
          source.stopReading()
        }
      }
    }
  } catch (cancelled: CancellationException) {
    throw cancelled
  } catch (_: Exception) {
    null
  }

private fun readChatVideoPoster(source: MediaDataSource): ChatVideoPoster? =
  source.use {
    val retriever = MediaMetadataRetriever()
    try {
      retriever.setDataSource(it)
      val durationMs = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull() ?: 0L
      retriever
        .getScaledFrameAtTime(0L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC, POSTER_MAX_DIMENSION, POSTER_MAX_DIMENSION)
        ?.let { frame -> ChatVideoPoster(frame.asImageBitmap(), durationMs.coerceAtLeast(0L)) }
    } finally {
      retriever.release()
    }
  }

@OptIn(UnstableApi::class)
private class ChatPosterDataSource(
  private val factory: DataSource.Factory,
  private val uri: String,
) : MediaDataSource() {
  private var source: DataSource? = null
  private var nextPosition = 0L
  private var length = C.LENGTH_UNSET.toLong()
  private var remainingBudget = POSTER_READ_LIMIT_BYTES

  @Volatile private var stopped = false

  fun stopReading() {
    stopped = true
  }

  @Synchronized
  override fun getSize(): Long {
    if (source == null) openAt(0L)
    return length
  }

  @Synchronized
  override fun readAt(
    position: Long,
    buffer: ByteArray,
    offset: Int,
    size: Int,
  ): Int {
    if (size == 0) return 0
    if (stopped || remainingBudget <= 0L || length in 0L..position) return -1
    if (source == null || nextPosition != position) openAt(position)
    val read = checkNotNull(source).read(buffer, offset, size)
    if (read == C.RESULT_END_OF_INPUT) return -1
    nextPosition += read
    remainingBudget -= read
    return read
  }

  @Synchronized
  override fun close() {
    source?.close()
    source = null
  }

  private fun openAt(position: Long) {
    source?.close()
    val opened = factory.createDataSource()
    source = opened
    val spec =
      DataSpec
        .Builder()
        .setUri(uri.toUri())
        .setPosition(position)
        .build()
    val available = opened.open(spec)
    if (length < 0L && available >= 0L) length = position + available
    nextPosition = position
  }
}
