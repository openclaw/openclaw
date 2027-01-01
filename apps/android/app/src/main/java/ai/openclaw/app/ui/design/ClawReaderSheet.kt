package ai.openclaw.app.ui.design

import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.AppModalBottomSheet
import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.tween
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.awaitVerticalTouchSlopOrCancellation
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.util.VelocityTracker
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onPlaced
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Velocity
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.lerp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.launch
import kotlin.math.abs
import kotlin.math.roundToInt

private const val RESTING_HEIGHT = 0.68f
private val readerResize = tween<Float>(durationMillis = 230, easing = CubicBezierEasing(0.2f, 0f, 0f, 1f))

/**
 * A sheet for reading something in full. It opens over part of the page and fills it when the handle
 * or header is dragged up or the handle is tapped. Back returns to the smaller size before closing.
 * [content] scrolls itself, [actions] sit beside Close, and [footer] is usually a [ClawFooter].
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ClawReaderSheet(
  title: String,
  onDismissRequest: () -> Unit,
  modifier: Modifier = Modifier,
  onBack: (() -> Unit)? = null,
  actions: @Composable RowScope.() -> Unit = {},
  footer: (@Composable () -> Unit)? = null,
  content: @Composable ColumnScope.() -> Unit,
) {
  var expanded by rememberSaveable { mutableStateOf(false) }
  val growth = remember { Animatable(if (expanded) 1f else 0f) }
  val scope = rememberCoroutineScope()
  val radius = lerp(ClawTheme.radii.sheet, 20.dp, growth.value)

  fun resize(expand: Boolean) {
    expanded = expand
    scope.launch { growth.animateTo(if (expand) 1f else 0f, readerResize) }
  }

  AppModalBottomSheet(
    onDismissRequest = onDismissRequest,
    modifier = modifier,
    sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
    containerColor = ClawTheme.colors.surfaceRaised,
    contentColor = ClawTheme.colors.text,
    shape = RoundedCornerShape(topStart = radius, topEnd = radius),
    dragHandle = null,
  ) {
    BackHandler(enabled = expanded || onBack != null) { if (expanded) resize(false) else onBack?.invoke() }
    val window = LocalWindowInfo.current.containerSize
    val bars = WindowInsets.systemBars
    var headerPlacement by remember { mutableStateOf<LayoutCoordinates?>(null) }
    Column(
      Modifier
        .fillMaxWidth()
        .layout { measurable, constraints ->
          val page = window.height - bars.getTop(this) - bars.getBottom(this)
          val height = (page * (RESTING_HEIGHT + (1f - RESTING_HEIGHT) * growth.value)).roundToInt().coerceIn(0, constraints.maxHeight)
          val placeable = measurable.measure(constraints.copy(minHeight = height, maxHeight = height))
          layout(placeable.width, height) { placeable.place(0, 0) }
        }.padding(bottom = 4.dp),
    ) {
      Column(
        Modifier.fillMaxWidth().onPlaced { headerPlacement = it }.pointerInput(Unit) {
          awaitEachGesture {
            val down = awaitFirstDown(requireUnconsumed = false)
            val start = growth.value
            // Pulling a resting sheet down stays with the sheet, which closes.
            val drag = awaitVerticalTouchSlopOrCancellation(down.id) { change, over -> if (over < 0f || start > 0f) change.consume() } ?: return@awaitEachGesture

            // The header moves with the finger, so distances come from the window.
            fun fingerY(position: Offset) = headerPlacement?.takeIf { it.isAttached }?.localToWindow(position)?.y ?: position.y
            val origin = fingerY(drag.position)
            val travel = window.height * (1f - RESTING_HEIGHT)
            val velocity = VelocityTracker()
            var distance = 0f
            while (true) {
              val change = awaitPointerEvent().changes.firstOrNull { it.id == drag.id } ?: break
              val y = fingerY(change.position)
              distance = origin - y
              velocity.addPosition(change.uptimeMillis, Offset(0f, y))
              if (!change.pressed) break
              change.consume()
              val target = (start + distance / travel).coerceIn(0f, 1f)
              scope.launch { growth.snapTo(target) }
            }
            val fast = abs(velocity.calculateVelocity().y) > 520.dp.toPx()
            val committed = abs(distance) > 84.dp.toPx() || (fast && abs(distance) > 26.dp.toPx())
            resize(if (committed) distance > 0f else start > 0.5f)
          }
        },
      ) {
        val handleLabel = if (expanded) nativeString("Collapse preview") else nativeString("Expand preview")
        ClawSheetHandle(
          Modifier
            .align(Alignment.CenterHorizontally)
            .layout { measurable, constraints ->
              val handle = measurable.measure(constraints)
              layout(handle.width, handle.height - 6.dp.roundToPx()) { handle.place(0, 0) }
            }.width(96.dp)
            .clickable(role = Role.Button) { resize(!expanded) }
            .semantics { contentDescription = handleLabel },
        )
        FlowRow(
          modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp).padding(start = if (onBack == null) 16.dp else 8.dp, top = 2.dp, end = 8.dp, bottom = 2.dp),
          horizontalArrangement = Arrangement.spacedBy(4.dp, Alignment.End),
          verticalArrangement = Arrangement.Center,
          itemVerticalAlignment = Alignment.CenterVertically,
        ) {
          Row(Modifier.weight(1f).widthIn(max = 160.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            onBack?.let { ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_arrow_back), nativeString("Back"), it) }
            Text(
              text = title,
              modifier = Modifier.weight(1f).padding(horizontal = 8.dp).semantics { heading() },
              style = ClawTheme.type.title.copy(fontSize = 18.sp, lineHeight = 23.4.sp),
              maxLines = 2,
              overflow = TextOverflow.Ellipsis,
            )
          }
          Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            actions()
            ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_close), nativeString("Close"), onDismissRequest)
          }
        }
      }
      Column(Modifier.fillMaxWidth().weight(1f).nestedScroll(ReadingScroll), content = content)
      footer?.invoke()
    }
  }
}

/** Reaching the first line must not start closing the sheet. */
private object ReadingScroll : NestedScrollConnection {
  override fun onPostScroll(
    consumed: Offset,
    available: Offset,
    source: NestedScrollSource,
  ): Offset = Offset(0f, available.y)

  override suspend fun onPostFling(
    consumed: Velocity,
    available: Velocity,
  ): Velocity = Velocity(0f, available.y)
}
