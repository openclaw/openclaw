package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawTheme
import androidx.annotation.DrawableRes
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

/** The single line that stands for a stretch of work. The claw replaces the icon while a step runs. */
@Composable
internal fun ChatActivityLine(
  label: String,
  expanded: Boolean?,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
  live: Boolean = false,
  @DrawableRes icon: Int = R.drawable.ic_symbol_layers,
  spokenDetail: String? = null,
  /** False when the line names something other than the agent’s work. */
  activity: Boolean = true,
) {
  val description = listOfNotNull(if (activity) nativeString("Activity: \$summary", label) else label, spokenDetail?.takeIf(String::isNotEmpty)).joinToString(". ")
  val state = expanded?.let { if (it) nativeString("Expanded") else nativeString("Collapsed") }
  Row(
    modifier =
      modifier
        .clip(RoundedCornerShape(ClawTheme.radii.control))
        .clickable(role = Role.Button, onClick = onClick)
        .heightIn(min = ClawTheme.spacing.touchTarget)
        .semantics(mergeDescendants = true) {
          contentDescription = description
          state?.let { stateDescription = it }
          if (live) liveRegion = LiveRegionMode.Polite
        },
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    if (live) WorkingClawIcon() else Icon(ImageVector.vectorResource(icon), contentDescription = null, modifier = Modifier.size(20.dp), tint = ClawTheme.colors.textMuted)
    Text(
      label,
      modifier = Modifier.weight(1f, fill = false),
      style = ClawTheme.type.body.copy(fontWeight = FontWeight.SemiBold),
      color = ClawTheme.colors.textMuted,
      maxLines = if (live) 1 else Int.MAX_VALUE,
      overflow = TextOverflow.Ellipsis,
    )
    Icon(
      ImageVector.vectorResource(if (expanded == true) R.drawable.ic_symbol_expand_less else R.drawable.ic_symbol_expand_more),
      contentDescription = null,
      modifier = Modifier.size(18.dp),
      tint = ClawTheme.colors.textMuted,
    )
  }
}
