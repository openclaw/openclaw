package ai.openclaw.app.ui.chat

import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlin.math.abs

/** Where pulling the conversation past its last message leads. */
internal class ChatEndPullTarget(
  val title: String,
  val open: () -> Unit,
)

/** Null while the shortcut is off, so an ordinary scroll never leaves the conversation. */
internal val LocalChatEndPull = compositionLocalOf<ChatEndPullTarget?> { null }

private val revealDistance = 48.dp
private val openDistance = 144.dp

/**
 * Watches a drag without consuming it. Only a drag that starts at the last message counts, and only the part no
 * scrolling area used, so reading a long command output or selecting text opens nothing.
 */
@Stable
internal class ChatEndPullState {
  /** 0 when nothing shows, 1 when letting go opens the target. */
  var progress by mutableFloatStateOf(0f)
    internal set
  var modifier: Modifier = Modifier
    internal set
  internal var unused = 0f
  internal val connection =
    object : NestedScrollConnection {
      override fun onPostScroll(
        consumed: Offset,
        available: Offset,
        source: NestedScrollSource,
      ): Offset {
        if (source == NestedScrollSource.UserInput && available.y < 0f) unused -= available.y
        return Offset.Zero
      }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun rememberChatEndPull(
  listState: LazyListState,
  enabled: Boolean,
): ChatEndPullState {
  val state = remember(listState) { ChatEndPullState() }
  val target by rememberUpdatedState(LocalChatEndPull.current)
  val active = enabled && target != null && !WindowInsets.isImeVisible
  val haptics = LocalHapticFeedback.current
  LaunchedEffect(active) { if (!active) state.progress = 0f }
  state.modifier =
    if (!active) {
      Modifier
    } else {
      Modifier.nestedScroll(state.connection).pointerInput(listState) {
        awaitEachGesture {
          val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
          // The conversation is laid out from its end, so nothing lies "backward" at the last message.
          if (listState.canScrollBackward) return@awaitEachGesture
          var vertical = false
          state.unused = 0f
          try {
            while (true) {
              val event = awaitPointerEvent(PointerEventPass.Initial)
              val change = event.changes.singleOrNull { it.id == down.id }
              // A second finger, or Android claiming the gesture, ends the pull without opening anything.
              if (change == null || event.changes.size > 1 || (!change.pressed && change.isConsumed)) break
              val pull = down.position - change.position
              if (!vertical && pull.getDistance() > viewConfiguration.touchSlop) {
                if (pull.y <= abs(pull.x)) break
                vertical = true
              }
              if (!change.pressed) {
                if (state.progress >= 1f) target?.open()
                break
              }
              val distance = if (vertical) minOf(pull.y, state.unused + viewConfiguration.touchSlop) else 0f
              val next = ((distance - revealDistance.toPx()) / (openDistance - revealDistance).toPx()).coerceIn(0f, 1f)
              if (next >= 1f && state.progress < 1f) haptics.performHapticFeedback(HapticFeedbackType.GestureThresholdActivate)
              state.progress = next
            }
          } finally {
            state.progress = 0f
          }
        }
      }
    }
  return state
}

/** A ring that fills as the pull nears its target, above the target's name. */
@Composable
internal fun ChatEndPullIndicator(
  state: ChatEndPullState,
  modifier: Modifier = Modifier,
) {
  val target = LocalChatEndPull.current ?: return
  val progress = state.progress
  if (progress <= 0f) return
  val track = ClawTheme.colors.hairline
  val ink = ClawTheme.colors.textMuted
  Column(
    modifier = modifier.alpha((progress * 2f).coerceAtMost(1f)).clearAndSetSemantics {},
    horizontalAlignment = Alignment.CenterHorizontally,
    verticalArrangement = Arrangement.spacedBy(4.dp),
  ) {
    Canvas(Modifier.size(20.dp)) {
      val stroke = Stroke(1.5.dp.toPx(), cap = StrokeCap.Round)
      val inset = stroke.width / 2
      val arc = Size(size.width - stroke.width, size.height - stroke.width)
      drawArc(track, 0f, 360f, useCenter = false, topLeft = Offset(inset, inset), size = arc, style = stroke)
      drawArc(ink, -90f, 360f * progress, useCenter = false, topLeft = Offset(inset, inset), size = arc, style = stroke)
    }
    Text(target.title, style = ClawTheme.type.captionSmall, color = ink, maxLines = 1, overflow = TextOverflow.Ellipsis)
  }
}
