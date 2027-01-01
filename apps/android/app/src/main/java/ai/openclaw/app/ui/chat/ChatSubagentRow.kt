package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatSubagent
import ai.openclaw.app.chat.ChatSubagentState
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.ProviderBrandIcon
import ai.openclaw.app.ui.design.personHue
import ai.openclaw.app.ui.design.providerIconSlug
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.ClipOp
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay

private const val FACT_SEPARATOR = "·"

/** The robot that stands for a subagent everywhere in chat. */
@Composable
internal fun SubagentGlyph(
  size: Dp,
  color: Color,
  modifier: Modifier = Modifier,
) {
  Canvas(modifier.size(size)) {
    scale(this.size.minDimension / 24f, pivot = Offset.Zero) {
      drawRoundRect(color, Offset(4f, 8f), Size(16f, 12f), CornerRadius(2f), Stroke(1.8f))
      drawPath(
        Path().apply {
          moveTo(12f, 8f)
          lineTo(12f, 4f)
          lineTo(8f, 4f)
          moveTo(2f, 14f)
          lineTo(4f, 14f)
          moveTo(20f, 14f)
          lineTo(22f, 14f)
          moveTo(15f, 13f)
          lineTo(15f, 15f)
          moveTo(9f, 13f)
          lineTo(9f, 15f)
        },
        color,
        style = Stroke(1.8f, cap = StrokeCap.Round, join = StrokeJoin.Round),
      )
    }
  }
}

// Muted tile and glyph pairs for dark surfaces, chosen by the child's key so it keeps its look.
private val darkMarks =
  listOf(
    Color(0xFF34383B) to Color(0xFFBDC3C7),
    Color(0xFF34414B) to Color(0xFFAFC4D4),
    Color(0xFF38353E) to Color(0xFFBEB6CA),
    Color(0xFF30383C) to Color(0xFFACBEC5),
    Color(0xFF3C363A) to Color(0xFFC6B9C1),
    Color(0xFF3A3832) to Color(0xFFC3BEAE),
  )

@Composable
internal fun SubagentMark(
  key: String,
  size: Dp,
  modifier: Modifier = Modifier,
) {
  val dark = ClawTheme.colors.canvas.luminance() < 0.5f
  val (tile, glyph) =
    remember(key, dark) {
      val hue = personHue(key)
      if (dark) darkMarks[(key.hashCode().toUInt() % darkMarks.size.toUInt()).toInt()] else Color.hsl(hue, 0.45f, 0.94f) to Color.hsl(hue, 0.45f, 0.36f)
    }
  Box(modifier.size(size).background(tile, CircleShape), contentAlignment = Alignment.Center) { SubagentGlyph(size * 0.625f, glyph) }
}

/** Up to three children, each one leaving room for the one before it. */
@Composable
internal fun SubagentMarks(keys: List<String>) {
  Row(horizontalArrangement = Arrangement.spacedBy((-3).dp)) {
    keys.take(3).forEachIndexed { index, key ->
      SubagentMark(
        key,
        21.dp,
        if (index == 0) {
          Modifier
        } else {
          Modifier.drawWithContent {
            val center = Offset(if (layoutDirection == LayoutDirection.Rtl) size.width + 7.5.dp.toPx() else -7.5.dp.toPx(), size.height / 2)
            clipPath(Path().apply { addOval(Rect(center, 12.2.dp.toPx())) }, ClipOp.Difference) { this@drawWithContent.drawContent() }
          }
        },
      )
    }
  }
}

internal fun ChatSubagentState.label(): String =
  when (this) {
    ChatSubagentState.Working -> nativeString("Working")
    ChatSubagentState.Waiting -> nativeString("Waiting")
    ChatSubagentState.Queued -> nativeString("Queued")
    ChatSubagentState.Done -> nativeString("Done")
    ChatSubagentState.Failed -> nativeString("Failed")
    ChatSubagentState.Stopped -> nativeString("Stopped")
    ChatSubagentState.TimedOut -> nativeString("Timed out")
  }

internal val ChatSubagentState.failed: Boolean
  get() = this == ChatSubagentState.Failed || this == ChatSubagentState.TimedOut

/** State, model and time worked. The state stays out while the child is simply working. */
@Composable
internal fun SubagentFacts(
  child: ChatSubagent,
  showState: Boolean,
) {
  val style = ClawTheme.type.caption.copy(fontSize = 13.sp, lineHeight = 18.2.sp, fontWeight = FontWeight.Normal)
  val muted = ClawTheme.colors.textMuted
  val elapsed = subagentElapsedMs(child)?.takeIf { it >= 1_000 }?.let(::formatChatDurationCompact)
  val facts =
    buildList<@Composable () -> Unit> {
      if (showState) add { Text(child.state.label(), style = style, color = if (child.state.failed) ClawTheme.colors.danger else muted) }
      child.model?.let { model ->
        add {
          Row(horizontalArrangement = Arrangement.spacedBy(5.dp), verticalAlignment = Alignment.CenterVertically) {
            child.modelProvider?.takeIf { providerIconSlug(it) != null }?.let { ProviderBrandIcon(it, 12.dp, tint = muted) }
            Text(model.substringAfterLast('/'), style = style, color = muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
          }
        }
      }
      elapsed?.let { add { Text(it, style = style, color = muted) } }
    }
  FlowRow(horizontalArrangement = Arrangement.spacedBy(5.dp), itemVerticalAlignment = Alignment.CenterVertically) {
    facts.forEachIndexed { index, fact ->
      if (index > 0) Text(FACT_SEPARATOR, style = style, color = muted)
      fact()
    }
  }
}

@Composable
private fun subagentElapsedMs(child: ChatSubagent): Long? {
  val startedAt = child.startedAt
  if (child.state.finished || startedAt == null || child.state == ChatSubagentState.Queued) return child.runtimeMs
  var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
  LaunchedEffect(child.key) {
    while (true) {
      delay(1_000)
      now = System.currentTimeMillis()
    }
  }
  return now - startedAt
}

@Composable
internal fun SubagentRow(
  child: ChatSubagent,
  onClick: () -> Unit,
  contentPadding: PaddingValues,
  spacing: Dp,
  nameColor: Color = ClawTheme.colors.text,
) {
  Row(
    Modifier
      .fillMaxWidth()
      .clickable(role = Role.Button, onClick = onClick)
      .padding(contentPadding),
    horizontalArrangement = Arrangement.spacedBy(spacing),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    SubagentMark(child.key, 32.dp)
    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
      Text(child.name, style = ClawTheme.type.body, color = nameColor)
      SubagentFacts(child, showState = child.state != ChatSubagentState.Working)
    }
    Icon(ImageVector.vectorResource(R.drawable.ic_symbol_chevron_right), contentDescription = null, modifier = Modifier.size(20.dp), tint = ClawTheme.colors.textMuted)
  }
}
