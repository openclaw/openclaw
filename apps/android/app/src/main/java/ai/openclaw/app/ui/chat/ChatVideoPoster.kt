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
private const val POSTER_BLOCK_BYTES = 256 * 1024
private const val POSTER_BLOCKS_KEPT = 8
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

// Android reads a video header in small pieces from scattered places. One request per block keeps that from
// becoming one connection per piece.
@OptIn(UnstableApi::class)
private class ChatPosterDataSource(
  private val factory: DataSource.Factory,
  private val uri: String,
) : MediaDataSource() {
  private val blocks = LruCache<Long, ByteArray>(POSTER_BLOCKS_KEPT)
  private var length = C.LENGTH_UNSET.toLong()
  private var remainingBudget = POSTER_READ_LIMIT_BYTES

  @Volatile private var stopped = false

  fun stopReading() {
    stopped = true
  }

  @Synchronized
  override fun getSize(): Long {
    block(0L)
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
    if (stopped || length in 0L..position) return -1
    val block = block(position / POSTER_BLOCK_BYTES) ?: return -1
    val start = (position % POSTER_BLOCK_BYTES).toInt()
    if (start >= block.size) return -1
    val read = minOf(size, block.size - start)
    block.copyInto(buffer, offset, start, start + read)
    return read
  }

  override fun close() = Unit

  private fun block(index: Long): ByteArray? = blocks.get(index) ?: loadBlock(index)?.also { blocks.put(index, it) }

  private fun loadBlock(index: Long): ByteArray? {
    if (stopped || remainingBudget <= 0L) return null
    val position = index * POSTER_BLOCK_BYTES
    val spec = DataSpec.Builder().setUri(uri.toUri()).setPosition(position)
    if (length >= 0L) spec.setLength(minOf(POSTER_BLOCK_BYTES.toLong(), length - position))
    val source = factory.createDataSource()
    try {
      val available = source.open(spec.build())
      if (length < 0L && available >= 0L) length = position + available
      val block = ByteArray(POSTER_BLOCK_BYTES)
      var filled = 0
      while (filled < block.size && !stopped) {
        val read = source.read(block, filled, block.size - filled)
        if (read == C.RESULT_END_OF_INPUT) break
        filled += read
      }
      remainingBudget -= filled
      return block.copyOf(filled)
    } finally {
      source.close()
    }
  }
}
