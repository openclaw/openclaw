package ai.openclaw.app.ui.design

import androidx.compose.foundation.Canvas
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp

internal val voiceWaveHeights =
  listOf(4, 9, 14, 8, 6, 18, 27, 21, 9, 16, 30, 44, 32, 18, 14, 21, 29, 16, 10, 6, 13, 23, 35, 29, 17, 11, 8, 18, 29, 20, 14, 6, 10, 17, 26, 19, 11, 6, 4)

/** The voice bars in the selected theme. A [level] of 0 rests every bar at its minimum height. */
@Composable
internal fun VoiceWaveBars(
  modifier: Modifier = Modifier,
  level: Float = 1f,
  color: Color = ClawTheme.colors.accent,
) {
  Canvas(modifier) {
    val cell = size.width / voiceWaveHeights.size
    val barWidth = minOf(3.dp.toPx(), cell)
    val rest = 4.dp.toPx()
    voiceWaveHeights.forEachIndexed { index, height ->
      val barHeight = (rest + (height.dp.toPx() - rest) * level.coerceIn(0f, 1f)).coerceAtMost(size.height)
      drawRoundRect(
        color = color,
        topLeft = Offset(cell * (index + 0.5f) - barWidth / 2f, (size.height - barHeight) / 2f),
        size = Size(barWidth, barHeight),
        cornerRadius = CornerRadius(barWidth / 2f),
      )
    }
  }
}
