package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.gateway.GatewayLoadedImage
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawSpinner
import ai.openclaw.app.ui.design.ClawTheme
import android.widget.Toast
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculateCentroid
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.geometry.center
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlin.math.min
import kotlin.math.roundToInt

private const val PHOTO_ZOOM = 2.5f

@Composable
internal fun ChatImageViewer(
  image: ImageBitmap,
  onDismiss: () -> Unit,
) {
  var zoom by remember { mutableStateOf<ImageViewport?>(null) }
  ChatPhotoViewerFrame(title = nativeString("Image"), zoom = zoom, onDismiss = onDismiss) {
    ChatPhotoStage(image, nativeString("Image preview"), Modifier.fillMaxWidth().weight(1f), onZoomChange = { zoom = it }, onDismiss = onDismiss)
  }
}

@Composable
internal fun ChatImageGalleryViewer(
  images: List<ChatPhoto>,
  initialIndex: Int,
  loadImage: suspend (String) -> GatewayLoadedImage?,
  onDismiss: () -> Unit,
  thumbnails: List<ChatPhotoLoad> = remember(images) { images.map(::ChatPhotoLoad) },
) {
  if (images.isEmpty()) return
  val context = LocalContext.current
  val scope = rememberCoroutineScope()
  val decodeDispatcher = LocalChatImageDecodeDispatcher.current
  val originals = remember(images) { images.map(::ChatPhotoLoad) }
  val pager = rememberPagerState(initialIndex.coerceIn(images.indices)) { images.size }
  val current = pager.currentPage.coerceIn(images.indices)
  val photo = images[current]
  val currentLoad = originals[current]
  val zooms = remember(images) { mutableStateMapOf<Int, ImageViewport>() }
  val zoom = zooms[current]
  val name = photo.fileName ?: nativeString("Image")
  val shareError = nativeString("Could not open or share the file. Try again.")

  fun share(loaded: GatewayLoadedImage) {
    scope.launch {
      try {
        shareChatPhoto(context, photo, loaded)
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Exception) {
        Toast.makeText(context, shareError, Toast.LENGTH_SHORT).show()
      }
    }
  }

  ChatPhotoViewerFrame(
    title = if (images.size > 1) nativeString("\${current} of \${total}", current + 1, images.size) else name,
    zoom = zoom,
    shareLabel = nativeString("Share \${name}", name),
    onShare = currentLoad.original?.let { loaded -> { share(loaded) } },
    onRetry = if (currentLoad.failed && thumbnails.getOrNull(current)?.image != null) currentLoad::retry else null,
    onDismiss = onDismiss,
  ) {
    HorizontalPager(pager, Modifier.fillMaxWidth().weight(1f), userScrollEnabled = (zoom?.scale ?: 1f) == 1f) { page ->
      val load = originals.getOrNull(page) ?: return@HorizontalPager
      LaunchedEffect(load, load.attempt, decodeDispatcher) { load.loadOriginal(decodeDispatcher, loadImage) }
      DisposableEffect(load) { onDispose { load.clear() } }
      val image = load.image ?: thumbnails.getOrNull(page)?.image
      when {
        image != null -> ChatPhotoStage(image, images[page].caption ?: nativeString("Image preview"), Modifier.fillMaxSize(), onZoomChange = { if (it == null) zooms.remove(page) else zooms[page] = it }, onDismiss = onDismiss)
        load.failed -> ChatPhotoUnavailable(load::retry)
        else -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { ClawSpinner(nativeString("Loading image…"), color = Color.White) }
      }
    }
    photo.caption?.takeIf { images.size > 1 || it != name }?.let {
      Text(
        text = it,
        modifier =
          Modifier
            .widthIn(max = 560.dp)
            .heightIn(max = 160.dp)
            .verticalScroll(rememberScrollState())
            .padding(start = 16.dp, top = 8.dp, end = 16.dp, bottom = 4.dp)
            .semantics { liveRegion = LiveRegionMode.Polite },
        style = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium),
        color = Color.White,
        textAlign = TextAlign.Center,
      )
    }
    if (images.size > 1) {
      val strip = rememberLazyListState(current)
      LaunchedEffect(current) { strip.animateScrollToItem(current) }
      LazyRow(Modifier.padding(top = 5.dp), state = strip, horizontalArrangement = Arrangement.Center) {
        itemsIndexed(images) { index, item ->
          ChatPhotoTile(
            photo = item,
            load = thumbnails[index],
            modifier =
              Modifier
                .semantics { selected = index == current }
                .then(if (index == current) Modifier.border(2.dp, Color.White, RoundedCornerShape(13.dp)) else Modifier)
                .padding(3.dp)
                .size(56.dp, 50.dp),
            resolverReady = true,
            inboundMediaBasePath = null,
            loadImage = loadImage,
            shape = RoundedCornerShape(10.dp),
            onOpen = { scope.launch { pager.animateScrollToPage(index) } },
          )
        }
      }
    }
  }
}

@Composable
private fun ChatPhotoViewerFrame(
  title: String,
  zoom: ImageViewport?,
  onDismiss: () -> Unit,
  shareLabel: String = "",
  onShare: (() -> Unit)? = null,
  onRetry: (() -> Unit)? = null,
  content: @Composable ColumnScope.() -> Unit,
) {
  val density = LocalDensity.current
  Dialog(onDismissRequest = onDismiss, properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
    val view = LocalView.current
    SideEffect {
      val window = (view.parent as? DialogWindowProvider)?.window ?: return@SideEffect
      WindowCompat.getInsetsController(window, view).apply {
        isAppearanceLightStatusBars = false
        isAppearanceLightNavigationBars = false
      }
    }
    CompositionLocalProvider(LocalDensity provides density) {
      Column(
        Modifier
          .fillMaxSize()
          .background(ChatMediaStage)
          .safeDrawingPadding()
          .padding(bottom = 8.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
      ) {
        Row(
          Modifier.fillMaxWidth().heightIn(min = 64.dp).padding(horizontal = 8.dp, vertical = 4.dp),
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
          ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_arrow_back), nativeString("Back"), onDismiss, tint = Color.White)
          Text(
            text = title,
            modifier = Modifier.weight(1f).padding(horizontal = 8.dp).semantics { heading() },
            style = ClawTheme.type.title,
            color = Color.White,
            textAlign = TextAlign.Center,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
          )
          if (zoom != null) {
            val zoomed = zoom.scale > 1f
            ClawPlainIconButton(
              icon = ImageVector.vectorResource(if (zoomed) R.drawable.ic_symbol_zoom_out else R.drawable.ic_symbol_zoom_in),
              contentDescription = if (zoomed) nativeString("Reset zoom") else nativeString("Zoom in"),
              onClick = { if (zoomed) zoom.reset() else zoom.change(PHOTO_ZOOM) },
              tint = Color.White,
            )
          }
          onRetry?.let { ChatPhotoRetry(it) }
          onShare?.let { ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_share), shareLabel, it, tint = Color.White) }
        }
        content()
      }
    }
  }
}

@Composable
private fun ChatPhotoUnavailable(onRetry: () -> Unit) {
  Column(Modifier.fillMaxSize(), Arrangement.spacedBy(8.dp, Alignment.CenterVertically), Alignment.CenterHorizontally) {
    Icon(ImageVector.vectorResource(R.drawable.ic_symbol_broken_image), contentDescription = null, modifier = Modifier.size(38.dp), tint = Color.White)
    Text(nativeString("Couldn’t open this photo"), style = ClawTheme.type.section, color = Color.White, textAlign = TextAlign.Center)
    ChatPhotoRetry(onRetry)
  }
}

@Composable
private fun ChatPhotoRetry(onRetry: () -> Unit) {
  TextButton(onClick = onRetry) { Text(nativeString("Retry"), style = ClawTheme.type.label, color = Color.White) }
}

@Composable
private fun ChatPhotoStage(
  image: ImageBitmap,
  description: String,
  modifier: Modifier,
  onZoomChange: (ImageViewport?) -> Unit,
  onDismiss: () -> Unit,
) {
  var viewport by remember { mutableStateOf(Size.Zero) }
  val proportion = (image.width * 100f / image.height).roundToInt()
  val transform = remember(proportion, viewport) { ImageViewport(viewport, Size(image.width.toFloat(), image.height.toFloat())) }
  DisposableEffect(transform) {
    onZoomChange(transform)
    onDispose { onZoomChange(null) }
  }
  Box(
    modifier
      .clipToBounds()
      .onSizeChanged { viewport = Size(it.width.toFloat(), it.height.toFloat()) }
      .pointerInput(transform, onDismiss) {
        var lastTap: Offset? = null
        var lastTapTime = 0L
        awaitEachGesture {
          val down = awaitFirstDown()
          val startedOnImage = transform.imageBounds.contains(down.position)
          var stationary = true
          var multiplePointers = false
          var canceled = false
          var released = down
          do {
            val event = awaitPointerEvent()
            multiplePointers = multiplePointers || event.changes.size > 1
            stationary = stationary && event.changes.all { (it.position - down.position).getDistance() <= 4.dp.toPx() }
            canceled = canceled || event.changes.any { it.isConsumed }
            if (!canceled && (multiplePointers || (!stationary && transform.scale > 1f))) {
              val centroid = event.calculateCentroid(useCurrent = false)
              if (centroid != Offset.Unspecified) transform.change(event.calculateZoom(), centroid, event.calculatePan())
              event.changes.forEach { it.consume() }
            }
            released = event.changes.firstOrNull { it.id == down.id } ?: released
          } while (event.changes.any { it.pressed })
          val tap = !canceled && stationary && !multiplePointers && released.uptimeMillis - down.uptimeMillis < viewConfiguration.longPressTimeoutMillis
          if (tap && !startedOnImage && !transform.imageBounds.contains(released.position)) {
            onDismiss()
          } else if (tap && startedOnImage) {
            val previous = lastTap
            val elapsed = down.uptimeMillis - lastTapTime
            if (previous != null &&
              elapsed in viewConfiguration.doubleTapMinTimeMillis..viewConfiguration.doubleTapTimeoutMillis &&
              (previous - down.position).getDistance() <= viewConfiguration.touchSlop * 2
            ) {
              if (transform.scale > 1f) transform.reset() else transform.change(PHOTO_ZOOM, down.position)
              lastTap = null
            } else {
              lastTap = down.position
              lastTapTime = released.uptimeMillis
            }
          } else {
            lastTap = null
          }
        }
      },
  ) {
    Image(
      bitmap = image,
      contentDescription = description,
      contentScale = ContentScale.Fit,
      modifier =
        Modifier.fillMaxSize().graphicsLayer {
          scaleX = transform.scale
          scaleY = transform.scale
          translationX = transform.offset.x
          translationY = transform.offset.y
        },
    )
  }
}

/** Coordinates are stage pixels; the image is fitted once, then transformed around its center. */
internal class ImageViewport(
  private val viewport: Size,
  image: Size,
) {
  private val fit = if (viewport == Size.Zero) 0f else min(viewport.width / image.width, viewport.height / image.height)
  private val fitted = Size(image.width * fit, image.height * fit)
  var scale by mutableStateOf(1f)
    private set
  var offset by mutableStateOf(Offset.Zero)
    private set
  val imageBounds: Rect
    get() {
      val half = Offset(fitted.width * scale / 2, fitted.height * scale / 2)
      return Rect(viewport.center + offset - half, viewport.center + offset + half).intersect(Rect(Offset.Zero, viewport))
    }

  fun change(
    zoom: Float,
    focal: Offset = viewport.center,
    pan: Offset = Offset.Zero,
  ) {
    val next = (scale * zoom).coerceIn(1f, 4f)
    val ratio = next / scale
    // The same image pixel stays under the moving centroid, unless an edge clamp wins.
    val translated = (offset - (focal - viewport.center)) * ratio + (focal - viewport.center) + pan
    scale = next
    val maxX = ((fitted.width * scale - viewport.width) / 2).coerceAtLeast(0f)
    val maxY = ((fitted.height * scale - viewport.height) / 2).coerceAtLeast(0f)
    offset = Offset(if (maxX == 0f) 0f else translated.x.coerceIn(-maxX, maxX), if (maxY == 0f) 0f else translated.y.coerceIn(-maxY, maxY))
  }

  fun reset() {
    scale = 1f
    offset = Offset.Zero
  }
}
