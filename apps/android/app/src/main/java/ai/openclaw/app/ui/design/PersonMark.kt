package ai.openclaw.app.ui.design

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.LineHeightStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.em

private const val FNV_OFFSET = 0x811C9DC5.toInt()
private const val FNV_PRIME = 0x01000193
private const val PERSON_SATURATION = 0.48f
private const val PERSON_TEXT_CONTRAST = 4.6f

/** The same name keeps the same hue on every client. */
internal fun personHue(name: String): Float {
  var hash = FNV_OFFSET
  for (char in name.trim()) hash = (hash xor char.code) * FNV_PRIME
  return (hash.toUInt() % 360u).toFloat()
}

/** Darkens the person's hue until white initials are readable on it. */
internal fun personFill(name: String): Color {
  val hue = personHue(name)
  var lightness = 0.42f
  while (lightness > 0.2f) {
    val fill = Color.hsl(hue, PERSON_SATURATION, lightness)
    if (1.05f / (fill.luminance() + 0.05f) >= PERSON_TEXT_CONTRAST) return fill
    lightness -= 0.005f
  }
  return Color.hsl(hue, PERSON_SATURATION, 0.2f)
}

internal fun personInitials(name: String): String = badgeInitials(name, fallback = "?")

/** Initials of someone other than you. The name is always beside it, so it stays out of the accessibility tree. */
@Composable
internal fun ClawPersonMark(
  name: String,
  size: Dp,
  modifier: Modifier = Modifier,
) {
  val fill = remember(name) { personFill(name) }
  Box(modifier.size(size).background(fill, CircleShape).clearAndSetSemantics {}, contentAlignment = Alignment.Center) {
    // Initials belong to a fixed disc, so they do not grow with the text size.
    val fontSize = with(LocalDensity.current) { (size * 0.42f).toSp() }
    Text(
      text = personInitials(name),
      style =
        TextStyle(
          fontFamily = clawFontFamily,
          fontWeight = FontWeight.Bold,
          fontSize = fontSize,
          lineHeight = 1.em,
          letterSpacing = (-0.01f).em,
          lineHeightStyle = LineHeightStyle(LineHeightStyle.Alignment.Center, LineHeightStyle.Trim.None),
        ),
      color = Color.White,
      maxLines = 1,
      softWrap = false,
    )
  }
}
