package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.chat.imageLoadKey
import ai.openclaw.app.gateway.GatewayLoadedImage
import ai.openclaw.app.gateway.isInboundMediaSource
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeTextResource
import ai.openclaw.app.i18n.verbatimText
import ai.openclaw.app.ui.design.ClawSpinner
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.shareExportedFiles
import ai.openclaw.app.ui.stageExport
import android.content.Context
import android.util.Base64
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.PageSize
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import kotlin.math.roundToInt

private const val PHOTO_TILE_MAX_DIMENSION = 1080
private const val PHOTO_GRID_LIMIT = 4
private const val PHOTO_WIDTH_FRACTION = 0.82f

/** How many photos of one message load at a time. */
internal const val CHAT_PHOTO_LOAD_LIMIT = 4

private object PhotoRailPage : PageSize {
  override fun Density.calculateMainAxisPageSize(
    availableSpace: Int,
    pageSpacing: Int,
  ): Int = minOf((availableSpace * PHOTO_WIDTH_FRACTION).roundToInt(), 360.dp.roundToPx())
}

internal data class ChatPhoto(
  val alt: String? = null,
  val fileName: String? = null,
  val mimeType: String? = null,
  val artifactId: String? = null,
  val base64: String? = null,
  val width: Int = 0,
  val height: Int = 0,
) {
  val available: Boolean get() = artifactId != null || base64 != null
  val caption: String? get() = alt ?: fileName
}

internal fun ChatMessageContent.toChatPhoto(): ChatPhoto =
  ChatPhoto(
    alt = alt?.takeIf(String::isNotBlank),
    fileName = attachmentName(),
    mimeType = mimeType,
    artifactId = imageLoadKey().takeIf { base64.isNullOrBlank() },
    base64 = base64?.takeIf(String::isNotBlank),
    width = width ?: 0,
    height = height ?: 0,
  )

internal class ChatPhotoLoad(
  private val photo: ChatPhoto,
  private val slots: Semaphore = Semaphore(CHAT_PHOTO_LOAD_LIMIT),
  initialImage: ImageBitmap? = null,
  initialLoadedPath: String? = null,
  private val preserveInitialImage: Boolean = false,
) {
  internal var loadedPath: String? = initialLoadedPath
    private set
  var image by mutableStateOf<ImageBitmap?>(initialImage)
    private set
  var original by mutableStateOf<GatewayLoadedImage?>(null)
    private set
  var failed by mutableStateOf(false)
    private set
  var attempt by mutableIntStateOf(0)
    private set

  fun retry() {
    attempt += 1
  }

  fun clear() {
    image = null
    original = null
  }

  suspend fun loadTile(
    resolverReady: Boolean,
    reloadPath: String?,
    decodeDispatcher: CoroutineDispatcher,
    loadImage: suspend (String) -> GatewayLoadedImage?,
    waitingForHealth: Boolean = false,
  ) {
    if (image != null && (preserveInitialImage || reloadPath == null || reloadPath == loadedPath)) return
    image = null
    if (photo.base64 == null && !resolverReady) {
      failed = !waitingForHealth
      return
    }
    failed = false
    val decoded = slots.withPermit { fetch(decodeDispatcher, loadImage)?.let { decode(it, PHOTO_TILE_MAX_DIMENSION, decodeDispatcher) } }
    currentCoroutineContext().ensureActive()
    image = decoded
    if (decoded != null) loadedPath = reloadPath
    failed = decoded == null
  }

  suspend fun loadOriginal(
    decodeDispatcher: CoroutineDispatcher,
    loadImage: suspend (String) -> GatewayLoadedImage?,
  ) {
    if (original != null) return
    failed = false
    val loaded = fetch(decodeDispatcher, loadImage)
    val decoded = loaded?.let { decode(it, CHAT_DECODE_MAX_DIMENSION, decodeDispatcher) }
    currentCoroutineContext().ensureActive()
    image = decoded
    original = loaded.takeIf { decoded != null }
    failed = decoded == null
  }

  private suspend fun fetch(
    decodeDispatcher: CoroutineDispatcher,
    loadImage: suspend (String) -> GatewayLoadedImage?,
  ): GatewayLoadedImage? {
    val loaded =
      runCatching {
        if (photo.base64 != null) {
          withContext(decodeDispatcher) { decodeInlinePhoto(photo) }
        } else {
          photo.artifactId?.let { loadImage(it) }
        }
      }.getOrNull()
    currentCoroutineContext().ensureActive()
    return loaded
  }

  private suspend fun decode(
    loaded: GatewayLoadedImage,
    maxDimension: Int,
    decodeDispatcher: CoroutineDispatcher,
  ): ImageBitmap? = withContext(decodeDispatcher) { runCatching { decodeImageBytes(loaded.bytes, maxDimension)?.asImageBitmap() }.getOrNull() }
}

private fun decodeInlinePhoto(photo: ChatPhoto): GatewayLoadedImage? {
  val base64 = photo.base64?.takeIf { it.length <= Base64ImageSource.Inline.maxBase64Chars } ?: return null
  return GatewayLoadedImage(Base64.decode(base64, Base64.DEFAULT), photo.mimeType ?: "image/jpeg")
}

private fun reconcileChatPhotoLoad(
  prior: List<Pair<ChatPhoto, ChatPhotoLoad>>,
  totalCount: Int,
  index: Int,
  photo: ChatPhoto,
  slots: Semaphore,
  inboundMediaBasePath: String?,
): ChatPhotoLoad {
  prior.firstOrNull { (old, _) -> old == photo }?.let { return it.second }
  val sameSource =
    prior.firstOrNull { (old, _) ->
      (photo.artifactId != null && old.artifactId == photo.artifactId) ||
        (photo.base64 != null && old.base64 == photo.base64)
    }
  if (sameSource != null) {
    val load = sameSource.second
    return ChatPhotoLoad(photo, slots, initialImage = load.image, initialLoadedPath = load.loadedPath)
  }
  if (photo.base64 == null && photo.artifactId != null) {
    val matched =
      if (photo.fileName != null) {
        val named =
          prior.filter { (old, _) ->
            old.base64 != null && old.artifactId == null && old.fileName == photo.fileName &&
              (old.mimeType == null || photo.mimeType == null || old.mimeType.equals(photo.mimeType, ignoreCase = true))
          }
        named.singleOrNull()
          ?: prior.getOrNull(index)?.takeIf { (old, _) ->
            prior.size == totalCount && old.base64 != null && old.artifactId == null && old.fileName == photo.fileName
          }
      } else {
        prior.getOrNull(index)?.takeIf { (old, _) ->
          prior.size == totalCount &&
            old.base64 != null &&
            old.artifactId == null &&
            old.fileName == null &&
            old.alt == photo.alt &&
            (old.mimeType == null || photo.mimeType == null || old.mimeType.equals(photo.mimeType, ignoreCase = true))
        }
      }
    if (matched != null) {
      val load = matched.second
      val path = inboundMediaBasePath.takeIf { isInboundMediaSource(photo.artifactId) }
      return ChatPhotoLoad(photo, slots, initialImage = load.image, initialLoadedPath = path, preserveInitialImage = load.image != null)
    }
  }
  return ChatPhotoLoad(photo, slots)
}

@Composable
internal fun ChatPhotoGroup(
  photos: List<ChatPhoto>,
  user: Boolean,
  resolverReady: Boolean,
  waitingForHealth: Boolean = false,
  inboundMediaBasePath: String?,
  loadImage: suspend (String) -> GatewayLoadedImage?,
  slots: Semaphore = remember { Semaphore(CHAT_PHOTO_LOAD_LIMIT) },
) {
  val previous = remember(slots) { arrayOfNulls<List<Pair<ChatPhoto, ChatPhotoLoad>>>(1) }
  val loads =
    remember(photos, slots) {
      val prior = previous[0].orEmpty()
      val next = photos.mapIndexed { index, photo -> reconcileChatPhotoLoad(prior, photos.size, index, photo, slots, inboundMediaBasePath) }
      previous[0] = photos.zip(next)
      next
    }
  var openedIndex by rememberSaveable(photos.size) { mutableIntStateOf(-1) }

  @Composable
  fun Tile(
    index: Int,
    modifier: Modifier,
    remaining: Int = 0,
  ) = ChatPhotoTile(
    photo = photos[index],
    load = loads[index],
    modifier = modifier,
    resolverReady = resolverReady,
    waitingForHealth = waitingForHealth,
    inboundMediaBasePath = inboundMediaBasePath,
    loadImage = loadImage,
    imageModifier = rememberChatReaderAnchor(photos[index].artifactId ?: photos[index].base64)?.modifier ?: Modifier,
    remaining = remaining,
    onOpen = { openedIndex = index },
  )

  BoxWithConstraints {
    when {
      photos.size == 1 -> {
        val load = loads.single()
        var knownWidth by rememberSaveable(photos.size) { mutableIntStateOf(photos.single().width) }
        var knownHeight by rememberSaveable(photos.size) { mutableIntStateOf(photos.single().height) }
        LaunchedEffect(load.image) {
          load.image?.let {
            knownWidth = it.width
            knownHeight = it.height
          }
        }
        val width = load.image?.width ?: knownWidth.takeIf { it > 0 } ?: photos.single().width
        val height = load.image?.height ?: knownHeight.takeIf { it > 0 } ?: photos.single().height
        Tile(0, Modifier.chatPhotoSize(width, height, minOf(maxWidth * PHOTO_WIDTH_FRACTION, if (user) 320.dp else 360.dp)))
      }

      user -> {
        val side = (minOf(maxWidth * PHOTO_WIDTH_FRACTION, 260.dp) - 4.dp) / 2
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
          photos.indices.take(PHOTO_GRID_LIMIT).chunked(2).forEach { row ->
            Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
              row.forEach { index -> Tile(index, Modifier.size(side), remaining = if (index == PHOTO_GRID_LIMIT - 1) photos.size - PHOTO_GRID_LIMIT else 0) }
              if (row.size == 1) Spacer(Modifier.width(side))
            }
          }
        }
      }

      else -> {
        HorizontalPager(rememberPagerState { photos.size }, pageSize = PhotoRailPage, beyondViewportPageCount = 1, pageSpacing = 8.dp) { index ->
          Tile(index, Modifier.fillMaxWidth().aspectRatio(4f / 3f))
        }
      }
    }
  }
  if (photos.getOrNull(openedIndex)?.available == true) {
    val opened = photos.indices.filter { photos[it].available }
    ChatImageGalleryViewer(
      images = opened.map(photos::get),
      initialIndex = opened.indexOf(openedIndex),
      loadImage = loadImage,
      onDismiss = { openedIndex = -1 },
      thumbnails = opened.map(loads::get),
    )
  }
}

@Composable
internal fun ChatPhotoTile(
  photo: ChatPhoto,
  load: ChatPhotoLoad,
  modifier: Modifier,
  resolverReady: Boolean,
  waitingForHealth: Boolean = false,
  inboundMediaBasePath: String?,
  loadImage: suspend (String) -> GatewayLoadedImage?,
  shape: Shape = RoundedCornerShape(16.dp),
  imageModifier: Modifier = Modifier,
  remaining: Int = 0,
  openLabel: String = nativeString("Open image preview"),
  onOpen: () -> Unit,
) {
  val decodeDispatcher = LocalChatImageDecodeDispatcher.current
  val reloadPath = inboundMediaBasePath.takeIf { isInboundMediaSource(photo.artifactId) }
  if (photo.available) {
    LaunchedEffect(load, resolverReady, waitingForHealth, reloadPath, load.attempt, decodeDispatcher) {
      load.loadTile(resolverReady, reloadPath, decodeDispatcher, loadImage, waitingForHealth)
    }
  }
  val image = load.image
  val onHold = LocalChatHoldMessage.current
  val holdLabel = if (onHold == null) null else nativeString("Message actions")
  Box(
    modifier =
      modifier
        .clip(shape)
        .background(ClawTheme.colors.surface)
        .then(
          when {
            image != null -> Modifier.combinedClickable(role = Role.Button, onClickLabel = openLabel, onLongClickLabel = holdLabel, onLongClick = onHold, onClick = onOpen)
            load.failed -> Modifier.combinedClickable(role = Role.Button, onLongClickLabel = holdLabel, onLongClick = onHold, onClick = { load.retry() })
            else -> Modifier
          },
        ),
    contentAlignment = Alignment.Center,
  ) {
    when {
      image != null -> {
        Image(
          bitmap = image,
          contentDescription = photo.caption ?: nativeString("Image"),
          contentScale = ContentScale.Crop,
          modifier = Modifier.matchParentSize().then(imageModifier),
        )
        if (remaining > 0) {
          Box(Modifier.matchParentSize().background(Color.Black.copy(alpha = 0.5f)), contentAlignment = Alignment.Center) {
            Text(verbatimText("+$remaining").resolveNativeTextResource(), style = ClawTheme.type.title, color = Color.White)
          }
        }
      }

      !photo.available -> {
        ChatPhotoStatus(photo.fileName ?: nativeString("Attachment"))
      }

      load.failed -> {
        ChatPhotoStatus(nativeString("Image unavailable · Tap to retry"))
      }

      else -> {
        ClawSpinner(nativeString("Loading image…"), color = ClawTheme.colors.textMuted)
      }
    }
  }
}

@Composable
private fun ChatPhotoStatus(text: String) {
  Text(text, modifier = Modifier.padding(8.dp), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted, textAlign = TextAlign.Center)
}

private fun Modifier.chatPhotoSize(
  imageWidth: Int,
  imageHeight: Int,
  maxWidth: Dp,
): Modifier {
  val ratio = if (imageWidth > 0 && imageHeight > 0) imageWidth.toFloat() / imageHeight else 4f / 3f
  val width = minOf(maxWidth, 317.dp * ratio)
  return size(width.coerceAtLeast(48.dp), (width / ratio).coerceAtLeast(48.dp))
}

internal suspend fun shareChatPhoto(
  context: Context,
  photo: ChatPhoto,
  original: GatewayLoadedImage,
) {
  val mimeType = original.mimeType.substringBefore(';').trim()
  val name = chatAttachmentFileName(photo.fileName, mimeType, "Image")
  context.shareExportedFiles(listOf(context.stageExport(original.bytes, name, mimeType)), name)
}
