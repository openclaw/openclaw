package ai.openclaw.app.ui.chat

import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.clawFocusRing
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.indication
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Text
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.layout
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

private val pillEdge = 10.dp

/** Current work beside the draft, always in the same order. An absent slot takes no space. */
@Composable
internal fun ChatActivityPills(
  modifier: Modifier = Modifier,
  reply: (@Composable () -> Unit)? = null,
  suggestion: (@Composable () -> Unit)? = null,
  subagents: (@Composable () -> Unit)? = null,
  goal: (@Composable () -> Unit)? = null,
  progress: (@Composable () -> Unit)? = null,
  swarm: (@Composable () -> Unit)? = null,
  pullRequest: (@Composable () -> Unit)? = null,
) {
  val pills = listOfNotNull(reply, suggestion, subagents, goal, progress, swarm, pullRequest)
  if (pills.isEmpty()) return
  Row(
    modifier =
      modifier
        .layout { measurable, constraints ->
          // The dock insets its field; the pills scroll to the edges of the pane.
          val edge = pillEdge.roundToPx()
          val width = constraints.maxWidth + edge * 2
          val row = measurable.measure(constraints.copy(minWidth = width, maxWidth = width))
          layout(constraints.maxWidth, row.height) { row.place(-edge, 0) }
        }.graphicsLayer { compositingStrategy = CompositingStrategy.Offscreen }
        .drawWithContent {
          drawContent()
          val fade = 20.dp.toPx()
          val ltr = layoutDirection == LayoutDirection.Ltr
          val left = if (ltr) size.width - fade else 0f
          drawRect(
            Brush.horizontalGradient(if (ltr) listOf(Color.Black, Color.Transparent) else listOf(Color.Transparent, Color.Black), left, left + fade),
            topLeft = Offset(left, 0f),
            size = Size(fade, size.height),
            blendMode = BlendMode.DstIn,
          )
        }.horizontalScroll(rememberScrollState())
        .padding(start = pillEdge, top = 2.dp, end = pillEdge),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(6.dp),
  ) {
    pills.forEach { it() }
  }
}

@Composable
internal fun ChatActivityPill(
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
  contentDescription: String? = null,
  onLongClick: (() -> Unit)? = null,
  onLongClickLabel: String? = null,
  content: @Composable RowScope.() -> Unit,
) {
  val interactionSource = remember { MutableInteractionSource() }
  Row(
    modifier =
      modifier
        .heightIn(min = ClawTheme.spacing.touchTarget)
        .combinedClickable(
          interactionSource = interactionSource,
          indication = null,
          role = Role.Button,
          onLongClickLabel = onLongClickLabel,
          onLongClick = onLongClick,
          onClick = onClick,
        ).semantics { contentDescription?.let { this.contentDescription = it } }
        .padding(vertical = 4.dp)
        .clip(CircleShape)
        .background(ClawTheme.colors.surface)
        .border(1.dp, ClawTheme.colors.hairline, CircleShape)
        .clawFocusRing(interactionSource, CircleShape)
        .indication(interactionSource, ripple())
        .padding(horizontal = 14.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(8.dp),
    content = content,
  )
}

@Composable
internal fun ChatActivityPillLabel(
  text: String,
  modifier: Modifier = Modifier,
  color: Color = ClawTheme.colors.text,
) {
  Text(text, modifier, color, style = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium, lineHeight = 21.sp), maxLines = 1, overflow = TextOverflow.Ellipsis)
}

@Composable
internal fun ChatActivityPillDetail(text: String) {
  Text(text, color = ClawTheme.colors.textMuted, style = ClawTheme.type.caption.copy(fontSize = 12.5.sp, fontWeight = FontWeight.Normal), maxLines = 1)
}
