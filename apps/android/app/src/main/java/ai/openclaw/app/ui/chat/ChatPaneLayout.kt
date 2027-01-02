package ai.openclaw.app.ui.chat

import ai.openclaw.app.ui.TabletopPaneBounds
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.foldSafeRegion
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.waitForUpOrCancellation
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.recalculateWindowInsets
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Outline
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.SubcomposeLayout
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.positionInWindow
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.round
import androidx.window.layout.DisplayFeature

private data class TranscriptClip(
  val dockGap: Dp,
) : Shape {
  override fun createOutline(
    size: Size,
    layoutDirection: LayoutDirection,
    density: Density,
  ): Outline = Outline.Rectangle(Rect(0f, 0f, size.width, size.height + with(density) { dockGap.toPx() }))
}

/** Messages fade out behind the header, so its controls stay readable over any content. */
private fun Modifier.floatingHeaderFade(canvas: Color): Modifier =
  drawBehind {
    val top = -10.dp.toPx()
    val bottom = size.height + 34.dp.toPx()
    drawRect(
      Brush.verticalGradient(0f to canvas, 0.29f to canvas.copy(alpha = 0.95f), 0.57f to canvas.copy(alpha = 0.76f), 1f to canvas.copy(alpha = 0f), startY = top, endY = bottom),
      topLeft = Offset(0f, top),
      size = Size(size.width, bottom - top),
    )
  }

@Composable
internal fun ChatPaneLayout(
  tabletopPanes: TabletopPaneBounds?,
  features: List<DisplayFeature>,
  minimumInputHeight: Dp,
  minimumHeaderHeight: Dp,
  minimumReaderHeight: Dp,
  touchTarget: Dp,
  modifier: Modifier = Modifier,
  wrapsContent: Boolean = false,
  header: @Composable (compact: Boolean, tabletop: Boolean) -> Unit,
  transcript: @Composable (dockGap: Dp, headerInset: () -> Dp) -> Unit,
  status: @Composable () -> Unit,
  composer: @Composable (compact: Boolean, tabletop: Boolean) -> Unit,
) {
  val keyboard = LocalSoftwareKeyboardController.current
  // The transcript scrolls behind a floating header and starts below it.
  var headerInset by remember { mutableIntStateOf(0) }
  val density = LocalDensity.current
  val readHeaderInset = remember(density) { { with(density) { headerInset.toDp() } } }
  val canvas = ClawTheme.colors.canvas
  val transcriptModifier =
    Modifier.pointerInput(keyboard) {
      awaitEachGesture {
        val down = awaitFirstDown()
        val up = waitForUpOrCancellation() ?: return@awaitEachGesture
        if (up.uptimeMillis - down.uptimeMillis < viewConfiguration.longPressTimeoutMillis) keyboard?.hide()
      }
    }
  if (wrapsContent) {
    Column(modifier) {
      header(false, false)
      Box(transcriptModifier.weight(1f, fill = false).padding(horizontal = 24.dp)) { transcript(0.dp) { 0.dp } }
      composer(false, false)
    }
    return
  }
  SubcomposeLayout(modifier.fillMaxSize()) { constraints ->
    val width = constraints.maxWidth
    val height = constraints.maxHeight
    val padding = 10.dp.roundToPx()
    val gap = 8.dp.roundToPx()
    val composerPadding = 6.dp.roundToPx()
    val composerGap = 4.dp.roundToPx()
    val inputFloor = minimumInputHeight.roundToPx()
    val headerFloor = minimumHeaderHeight.roundToPx()
    val readerFloor = minimumReaderHeight.roundToPx()
    val statusFloor = touchTarget.roundToPx()
    val widthFloor = 320.dp.roundToPx()
    layout(width, height) {
      // This host is already inside scaffold/IME padding. Translate window facts only here.
      val origin = coordinates?.positionInWindow()?.round() ?: IntOffset.Zero
      val host = IntRect(origin, IntSize(width, height))
      val upper = tabletopPanes?.upper?.intersect(host)
      val lower = tabletopPanes?.lower?.intersect(host)
      val tabletop =
        upper != null && lower != null &&
          upper.width >= widthFloor && lower.width >= widthFloor &&
          upper.height >= headerFloor + readerFloor + statusFloor + padding * 2 + gap * 2 &&
          lower.height >= inputFloor + padding * 2
      val fallback = if (tabletop) host else foldSafeRegion(host, features, layoutDirection)
      val upperBounds = (if (tabletop) checkNotNull(upper) else fallback).translate(-origin)
      val lowerBounds = (if (tabletop) checkNotNull(lower) else fallback).translate(-origin)
      val lowerHeight = lowerBounds.height - if (tabletop) padding * 2 else 0
      val compact = lowerHeight < inputFloor + statusFloor * 2 + padding + gap + if (tabletop) padding + gap else composerPadding + composerGap
      val inset = if (tabletop || !compact) padding else 0
      val spacing = if (tabletop || !compact) gap else 0
      val composerInset =
        if (tabletop) {
          padding
        } else if (compact) {
          0
        } else {
          composerPadding
        }
      val composerSpacing = if (tabletop || compact) 0 else composerGap
      val dockGap = composerSpacing.toDp()
      subcompose(Unit) {
        Layout(
          content = {
            Box(if (tabletop || compact) Modifier else Modifier.floatingHeaderFade(canvas)) { header(compact, tabletop) }
            Box(Modifier.recalculateWindowInsets().clip(TranscriptClip(dockGap)).then(transcriptModifier)) {
              Box(Modifier.chatReadingColumn(tabletop)) { transcript(dockGap, readHeaderInset) }
            }
            Box(Modifier.clipToBounds().verticalScroll(rememberScrollState())) {
              if (tabletop) Column { status() }
            }
            Box(Modifier.clipOutside(top = composerSpacing, bottom = composerInset)) { composer(compact, tabletop) }
          },
        ) { measurables, _ ->
          val upperHeight = (upperBounds.height - inset * 2).coerceAtLeast(0)
          val lowerAvailable = (lowerBounds.height - inset - composerInset).coerceAtLeast(0)
          val headerLimit = if (tabletop) headerFloor else (lowerAvailable - inputFloor).coerceAtLeast(0)
          val headerPlaceable =
            measurables[0].measure(Constraints(minWidth = upperBounds.width, maxWidth = upperBounds.width, maxHeight = headerLimit))
          val headerGap = if (headerPlaceable.height > 0) spacing else 0
          // The input gets its real remaining height before transcript or auxiliary content.
          val composerLimit =
            if (tabletop) lowerAvailable else (lowerAvailable - headerPlaceable.height - headerGap - composerSpacing).coerceAtLeast(0)
          val composerWidth = chatComposerWidth(lowerBounds.width)
          val composerPlaceable =
            measurables[3].measure(Constraints(minWidth = composerWidth, maxWidth = composerWidth, maxHeight = composerLimit))
          val statusLimit =
            if (tabletop) (upperHeight - headerPlaceable.height - headerGap - readerFloor - spacing).coerceAtLeast(0) else 0
          val statusPlaceable =
            measurables[2].measure(Constraints(minWidth = upperBounds.width, maxWidth = upperBounds.width, maxHeight = statusLimit))
          val statusGap = if (statusPlaceable.height > 0) spacing else 0
          val overlay = if (tabletop || compact) 0 else inset + headerPlaceable.height + headerGap
          headerInset = overlay
          val readerHeight =
            overlay +
              (
                (if (tabletop) upperHeight else lowerAvailable) - headerPlaceable.height - headerGap - statusPlaceable.height - statusGap -
                  if (tabletop) 0 else composerPlaceable.height + composerSpacing
              ).coerceAtLeast(0)
          val readerPlaceable = measurables[1].measure(Constraints.fixed(upperBounds.width, readerHeight))
          layout(width, height) {
            readerPlaceable.place(upperBounds.left, upperBounds.top + inset + headerPlaceable.height + headerGap - overlay)
            headerPlaceable.place(upperBounds.left, upperBounds.top + inset)
            statusPlaceable.place(upperBounds.left, upperBounds.bottom - inset - statusPlaceable.height)
            composerPlaceable.place(lowerBounds.left + (lowerBounds.width - composerWidth) / 2, lowerBounds.bottom - composerInset - composerPlaceable.height)
          }
        }
      }.single().measure(Constraints.fixed(width, height)).place(0, 0)
    }
  }
}

private val chatColumnMaxWidth = 768.dp
private val wideChatPane = 600.dp

private fun Density.chatComposerWidth(paneWidth: Int): Int = if (paneWidth < wideChatPane.roundToPx()) paneWidth else minOf(paneWidth, chatColumnMaxWidth.roundToPx()) - 32.dp.roundToPx()

private fun Modifier.clipOutside(
  top: Int,
  bottom: Int,
): Modifier = drawWithContent { clipRect(top = -top.toFloat(), bottom = size.height + bottom) { this@drawWithContent.drawContent() } }

private fun Modifier.chatReadingColumn(tabletop: Boolean): Modifier =
  layout { measurable, constraints ->
    val pane = constraints.maxWidth
    val gutter =
      when {
        pane < wideChatPane.roundToPx() -> 18.dp
        tabletop -> 24.dp
        else -> 28.dp
      }.roundToPx()
    val column = (minOf(pane, chatColumnMaxWidth.roundToPx()) - gutter * 2).coerceAtLeast(0)
    val placeable = measurable.measure(constraints.copy(minWidth = column, maxWidth = column))
    layout(pane, placeable.height) { placeable.place((pane - column) / 2, 0) }
  }
