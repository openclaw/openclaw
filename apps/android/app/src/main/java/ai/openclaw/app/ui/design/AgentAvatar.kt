package ai.openclaw.app.ui.design

import ai.openclaw.app.GatewayAgentSummary
import ai.openclaw.app.ui.image.RemoteImageResult
import ai.openclaw.app.ui.image.decodeRemoteImageBitmap
import ai.openclaw.app.ui.image.safeRemoteImageStore
import android.util.Base64
import android.util.LruCache
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.unit.Dp
import coil3.compose.AsyncImagePainter
import coil3.compose.LocalPlatformContext
import coil3.compose.rememberAsyncImagePainter
import coil3.request.ImageRequest
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.lang.ref.ReferenceQueue
import java.lang.ref.WeakReference
import java.security.MessageDigest
import java.util.Locale

private const val AGENT_AVATAR_MAX_DIMENSION = 256
private const val AGENT_AVATAR_MAX_BYTES = 2 * 1024 * 1024
private const val AGENT_AVATAR_MAX_DATA_URL_PREFIX_CHARS = 26
private const val AGENT_AVATAR_DATA_CACHE_MAX_BYTES = 4 * 1024 * 1024
private const val AGENT_AVATAR_DATA_CACHE_ENTRIES = 16
private const val AGENT_AVATAR_DATA_MIN_BYTES = AGENT_AVATAR_DATA_CACHE_MAX_BYTES / AGENT_AVATAR_DATA_CACHE_ENTRIES

// Keep Android decoding inside the Gateway's shared avatar payload boundary.
private const val AGENT_AVATAR_MAX_DATA_URL_CHARS =
  ((AGENT_AVATAR_MAX_BYTES + 2) / 3) * 4 + AGENT_AVATAR_MAX_DATA_URL_PREFIX_CHARS
private val dataImageBase64Prefix =
  Regex("^data:(image/[a-z0-9.+-]+);base64,", RegexOption.IGNORE_CASE)
private val remoteImagePrefix = Regex("^https?://", RegexOption.IGNORE_CASE)
private val agentDataAvatarCache =
  object : LruCache<String, RemoteImageResult>(AGENT_AVATAR_DATA_CACHE_MAX_BYTES) {
    override fun sizeOf(
      key: String,
      value: RemoteImageResult,
    ): Int =
      when (value) {
        is RemoteImageResult.Raster -> value.bitmap.allocationByteCount.coerceAtLeast(AGENT_AVATAR_DATA_MIN_BYTES)
        is RemoteImageResult.Svg -> value.bytes.size.coerceAtLeast(AGENT_AVATAR_DATA_MIN_BYTES)
        RemoteImageResult.Failed -> AGENT_AVATAR_DATA_MIN_BYTES
      }
  }
private val agentDataKeyIndex = WeakIdentityKeyIndex()

internal sealed interface AgentAvatarSource {
  data class Data(
    val mimeType: String,
    val base64: String,
  ) : AgentAvatarSource {
    internal var rawSource: String? = null
  }

  data class Remote(
    val url: String,
  ) : AgentAvatarSource
}

/** Returns the authoritative Android-renderable agent avatar source, if present. */
internal fun agentAvatarSource(agent: GatewayAgentSummary): AgentAvatarSource? {
  val raw =
    agent.avatarUrl?.takeIf { it.isNotBlank() }
      ?: agent.avatar?.takeIf { it.isNotBlank() }
      ?: return null
  val candidate = raw.trim()
  if (remoteImagePrefix.containsMatchIn(candidate)) {
    return AgentAvatarSource.Remote(candidate)
  }
  if (candidate.length > AGENT_AVATAR_MAX_DATA_URL_CHARS) return null
  val prefix = dataImageBase64Prefix.find(candidate) ?: return null
  val base64 = candidate.substring(prefix.range.last + 1).trim().takeIf { it.isNotEmpty() } ?: return null
  val source =
    AgentAvatarSource.Data(
      mimeType = prefix.groupValues[1].lowercase(Locale.US),
      base64 = base64,
    )
  source.rawSource = raw
  return source
}

/** Renders an agent image when loading succeeds, otherwise the caller-owned fallback. */
@Composable
internal fun ClawAgentAvatar(
  source: AgentAvatarSource?,
  size: Dp,
  shape: Shape = CircleShape,
  fallback: @Composable () -> Unit,
) {
  if (source == null) {
    fallback()
    return
  }
  var result by remember(source) { mutableStateOf(peekCachedAgentAvatar(source)) }
  LaunchedEffect(source) {
    if (result != null) return@LaunchedEffect
    result =
      when (source) {
        is AgentAvatarSource.Remote -> {
          safeRemoteImageStore.get(source.url)
        }

        is AgentAvatarSource.Data -> {
          withContext(Dispatchers.Default) {
            loadAndCacheAgentAvatarData(source)
          } ?: RemoteImageResult.Failed
        }
      }
  }
  when (val image = result) {
    is RemoteImageResult.Raster -> {
      Image(
        bitmap = image.bitmap.asImageBitmap(),
        contentDescription = null,
        modifier = Modifier.size(size).clip(shape),
        contentScale = ContentScale.Crop,
      )
    }

    is RemoteImageResult.Svg -> {
      SvgAgentAvatar(bytes = image.bytes, size = size, shape = shape, fallback = fallback)
    }

    RemoteImageResult.Failed, null -> {
      fallback()
    }
  }
}

@Composable
private fun SvgAgentAvatar(
  bytes: ByteArray,
  size: Dp,
  shape: Shape,
  fallback: @Composable () -> Unit,
) {
  val context = LocalPlatformContext.current
  val request =
    remember(bytes, context) {
      ImageRequest
        .Builder(context)
        .data(bytes)
        .size(AGENT_AVATAR_MAX_DIMENSION)
        .build()
    }
  val painter = rememberAsyncImagePainter(model = request, contentScale = ContentScale.Crop)
  val painterState by painter.state.collectAsState()
  if (painterState !is AsyncImagePainter.State.Success) {
    fallback()
    return
  }
  Image(
    painter = painter,
    contentDescription = null,
    modifier = Modifier.size(size).clip(shape),
    contentScale = ContentScale.Crop,
  )
}

private class WeakIdentityKeyIndex {
  private class Entry(
    key: String,
    queue: ReferenceQueue<String>? = null,
  ) : WeakReference<String>(key, queue) {
    val identityHash: Int = System.identityHashCode(key)

    override fun hashCode(): Int = identityHash

    override fun equals(other: Any?): Boolean {
      if (this === other) return true
      val otherEntry = other as? Entry ?: return false
      val target = get() ?: return false
      return target === otherEntry.get()
    }
  }

  private val queue = ReferenceQueue<String>()
  private val entries = HashMap<Entry, String>()

  @Synchronized
  fun get(key: String): String? {
    expunge()
    return entries[Entry(key)]
  }

  @Synchronized
  fun put(
    key: String,
    value: String,
  ) {
    expunge()
    entries[Entry(key, queue)] = value
  }

  private fun expunge() {
    while (true) {
      val stale = queue.poll() as? Entry ?: return
      entries.remove(stale)
    }
  }
}

private fun agentAvatarDataCacheKey(source: AgentAvatarSource.Data): String {
  val digest = MessageDigest.getInstance("SHA-256")
  digest.update(source.mimeType.toByteArray())
  digest.update(0)
  digest.update(source.base64.toByteArray())
  return digest.digest().joinToString("") { "%02x".format(it) }
}

private fun peekCachedAgentAvatar(source: AgentAvatarSource): RemoteImageResult? =
  when (source) {
    is AgentAvatarSource.Remote -> safeRemoteImageStore.peek(source.url)
    is AgentAvatarSource.Data -> agentDataKeyIndex.get(source.rawSource ?: source.base64)?.let(agentDataAvatarCache::get)
  }

private fun loadAndCacheAgentAvatarData(source: AgentAvatarSource.Data): RemoteImageResult? {
  val cacheKey = agentAvatarDataCacheKey(source)
  val cached = agentDataAvatarCache.get(cacheKey)
  val resolved = cached ?: decodeAgentAvatarData(source)?.also { agentDataAvatarCache.put(cacheKey, it) } ?: return null
  agentDataKeyIndex.put(source.rawSource ?: source.base64, cacheKey)
  return resolved
}

private fun decodeAgentAvatarData(source: AgentAvatarSource.Data): RemoteImageResult? {
  val bytes = decodeAgentAvatarBase64(source.base64) ?: return null
  if (source.mimeType == "image/svg+xml") {
    return RemoteImageResult.Svg(bytes)
  }
  return decodeRemoteImageBitmap(
    bytes = bytes,
    maxDimension = AGENT_AVATAR_MAX_DIMENSION,
    expectedContentType = source.mimeType,
  )?.let(RemoteImageResult::Raster)
}

private fun decodeAgentAvatarBase64(base64: String): ByteArray? =
  runCatching { Base64.decode(base64, Base64.DEFAULT) }
    .getOrNull()
    ?.takeIf { it.isNotEmpty() && it.size <= AGENT_AVATAR_MAX_BYTES }
