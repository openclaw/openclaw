package ai.openclaw.app.ui.chat

import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.rememberSystemAnimationsEnabled
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.keyframes
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp

private val clawBodyPath by lazy {
  PathParser()
    .parsePathString(
      "M8.2 10 A5.2 5.2 0 1 0 8.2 20.4 A5.2 5.2 0 0 0 8.2 10 Z " +
        "M10.2 20 C14.5 20.8 19 18.6 22.3 13.2 C21 12.9 19.7 12.7 18.4 12.8 " +
        "L17.5 14.6 L16 12.9 L14.3 14.5 L13.5 13 L11.5 14.2 Z",
    ).toPath()
}
private val clawJawPath by lazy {
  PathParser()
    .parsePathString(
      "M5.6 12.2 C5.2 5.6 10.4 1.4 15.6 2 C19.4 2.6 21.8 5.2 22.6 8.2 " +
        "C20.9 7.7 19.2 7.6 17.6 7.9 L16.9 6.3 L15.2 8.5 " +
        "C13.6 9.4 12.2 10.9 11.6 12.4 L6.8 13 Z",
    ).toPath()
}

private const val CLAW_REST = -10f

/** The claw opens and closes twice, then rests. It stays still when system animations are off. */
@Composable
internal fun WorkingClawIcon(
  modifier: Modifier = Modifier,
  color: Color = ClawTheme.colors.accent,
) {
  val jaw = if (rememberSystemAnimationsEnabled()) snippingJaw() else null
  Canvas(modifier.size(21.dp)) {
    val scale = size.minDimension / 24f
    withTransform({ scale(scale, scale, pivot = Offset.Zero) }) {
      drawPath(path = clawBodyPath, color = color)
      withTransform({ rotate(jaw?.invoke() ?: CLAW_REST, pivot = Offset(8f, 15f)) }) {
        drawPath(path = clawJawPath, color = color)
      }
    }
  }
}

@Composable
private fun snippingJaw(): () -> Float {
  val ease = CubicBezierEasing(0.23f, 1f, 0.32f, 1f)
  val angle =
    rememberInfiniteTransition().animateFloat(
      initialValue = CLAW_REST,
      targetValue = CLAW_REST,
      animationSpec =
        infiniteRepeatable(
          keyframes {
            durationMillis = 2_400
            CLAW_REST at 144 using ease
            -25f at 240 using ease
            4f at 384 using ease
            -25f at 528 using ease
            -25f at 624 using ease
            4f at 768 using ease
            CLAW_REST at 1_008 using ease
          },
          RepeatMode.Restart,
        ),
    )
  return { angle.value }
}

/** What the agent is doing while there is no step to open and no text to read. */
@Composable
internal fun ChatWorkingLine(thinking: Boolean) {
  Row(
    modifier = Modifier.heightIn(min = ClawTheme.spacing.touchTarget).semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite },
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    WorkingClawIcon()
    Text(workingLabel(thinking), style = ClawTheme.type.body, color = ClawTheme.colors.textMuted)
  }
}

internal fun workingLabel(thinking: Boolean): String = if (thinking) nativeString("Thinking") else nativeString("Working")
