package ai.openclaw.app.ui.chat

import ai.openclaw.app.ui.design.ClawRowIcon
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.clawFocusRing
import androidx.annotation.DrawableRes
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.dropShadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.shadow.Shadow
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.constrainWidth
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.offset

internal data class ChatComposerSuggestion(
  val key: String,
  @param:DrawableRes val icon: Int,
  val title: String,
  val detail: String = "",
)

/** Follows what is being typed. Only this list scrolls, so the field and the keyboard stay where they are. */
@Composable
internal fun ChatComposerSuggestions(
  suggestions: List<ChatComposerSuggestion>,
  paneWidth: Dp,
  availableHeight: Dp,
  onSelect: (ChatComposerSuggestion) -> Unit,
) {
  if (suggestions.isEmpty()) return
  val shape = RoundedCornerShape(18.dp)
  val large = LocalDensity.current.fontScale >= 1.6f
  // Little room is left above the keyboard here; the description stays available to screen readers.
  val titleOnly = large || paneWidth <= 360.dp
  val limit =
    if (large) {
      60.dp
    } else if (titleOnly) {
      56.dp
    } else {
      142.dp
    }
  LazyColumn(
    Modifier
      .testTag("chat-suggestions")
      .padding(bottom = 2.dp)
      .outset(2.dp)
      .fillMaxWidth()
      .heightIn(max = minOf(limit, availableHeight))
      .dropShadow(shape, Shadow(radius = 5.dp, color = Color(0xFF101320).copy(alpha = 0.075f), offset = DpOffset(0.dp, 1.dp)))
      .clip(shape)
      .background(ClawTheme.colors.surfaceRaised),
  ) {
    items(suggestions, key = { it.key }) { suggestion ->
      SuggestionRow(suggestion, showDetail = !titleOnly) { onSelect(suggestion) }
    }
  }
}

@Composable
private fun SuggestionRow(
  suggestion: ChatComposerSuggestion,
  showDetail: Boolean,
  onClick: () -> Unit,
) {
  val interactionSource = remember { MutableInteractionSource() }
  val shape = RoundedCornerShape(ClawTheme.radii.card)
  Row(
    Modifier
      .fillMaxWidth()
      .clip(shape)
      .clawFocusRing(interactionSource, shape)
      .clickable(interactionSource, LocalIndication.current, role = Role.Button, onClick = onClick)
      .semantics { if (!showDetail && suggestion.detail.isNotEmpty()) contentDescription = listOf(suggestion.title, suggestion.detail).joinToString() }
      .heightIn(min = ClawTheme.spacing.row)
      .padding(horizontal = 14.dp, vertical = 8.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(16.dp),
  ) {
    ClawRowIcon(ImageVector.vectorResource(suggestion.icon))
    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
      Text(suggestion.title, style = ClawTheme.type.body, color = ClawTheme.colors.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
      if (showDetail && suggestion.detail.isNotEmpty()) {
        Text(suggestion.detail, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted, maxLines = 1, overflow = TextOverflow.Ellipsis)
      }
    }
  }
}

/** The list is slightly wider than the field below it. */
private fun Modifier.outset(amount: Dp): Modifier =
  layout { measurable, constraints ->
    val extra = amount.roundToPx()
    val placeable = measurable.measure(constraints.offset(horizontal = extra * 2))
    layout(constraints.constrainWidth(placeable.width - extra * 2), placeable.height) { placeable.place(-extra, 0) }
  }
