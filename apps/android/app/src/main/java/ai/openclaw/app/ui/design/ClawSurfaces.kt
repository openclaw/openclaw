package ai.openclaw.app.ui.design

import ai.openclaw.app.R
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** Groups related rows on one flat surface. Spacing and labels separate groups, not outlines. */
@Composable
internal fun ClawPanel(
  modifier: Modifier = Modifier,
  contentPadding: PaddingValues = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
  verticalArrangement: Arrangement.Vertical = Arrangement.Top,
  color: Color = ClawTheme.colors.surface,
  content: @Composable () -> Unit,
) {
  Surface(
    modifier = modifier.fillMaxWidth(),
    shape = RoundedCornerShape(ClawTheme.radii.panel),
    color = color,
    contentColor = ClawTheme.colors.text,
  ) {
    Column(modifier = Modifier.padding(contentPadding), verticalArrangement = verticalArrangement) {
      content()
    }
  }
}

/** Names what is missing or failed and offers the next step. Use [ClawStatus.Danger] for a failed load. */
@Composable
internal fun ClawEmptyState(
  title: String,
  modifier: Modifier = Modifier,
  body: String? = null,
  icon: ImageVector = ImageVector.vectorResource(R.drawable.ic_symbol_inbox),
  status: ClawStatus = ClawStatus.Neutral,
  action: (@Composable () -> Unit)? = null,
) {
  ClawBlank(modifier) {
    Icon(icon, contentDescription = null, modifier = Modifier.size(38.dp), tint = ClawTheme.colors.statusColors(status).first)
    Text(
      text = title,
      modifier = Modifier.semantics { heading() },
      style = ClawTheme.type.section.copy(fontSize = 19.sp, lineHeight = 27.5.sp),
      color = ClawTheme.colors.text,
      textAlign = TextAlign.Center,
    )
    body?.let { Text(text = it, style = ClawTheme.type.caption.copy(fontSize = 14.sp, lineHeight = 20.sp), color = ClawTheme.colors.textMuted, textAlign = TextAlign.Center) }
    action?.invoke()
  }
}

@Composable
internal fun ClawLoadingState(
  title: String,
  modifier: Modifier = Modifier,
) {
  ClawBlank(modifier) { ClawSpinner(contentDescription = title) }
}

@Composable
private fun ClawBlank(
  modifier: Modifier,
  content: @Composable () -> Unit,
) {
  Column(
    modifier = modifier.fillMaxWidth().heightIn(min = 260.dp).padding(28.dp),
    horizontalAlignment = Alignment.CenterHorizontally,
    verticalArrangement = Arrangement.spacedBy(16.dp, Alignment.CenterVertically),
  ) {
    content()
  }
}

@Composable
internal fun ClawSpinner(
  contentDescription: String?,
  modifier: Modifier = Modifier,
  size: Dp = 20.dp,
  strokeWidth: Dp = 2.5.dp,
  color: Color = ClawTheme.colors.accent,
) {
  CircularProgressIndicator(
    modifier = if (contentDescription == null) modifier.size(size) else modifier.size(size).semantics { this.contentDescription = contentDescription },
    color = color,
    strokeWidth = strokeWidth,
    trackColor = Color.Transparent,
  )
}

/**
 * One-line connection or delivery status with its recovery beside it. Omit [icon] to show progress.
 * An [inline] strip sits inside a reply and is only as wide as its content.
 */
@Composable
internal fun ClawStatusStrip(
  text: String,
  modifier: Modifier = Modifier,
  icon: ImageVector? = null,
  status: ClawStatus = ClawStatus.Neutral,
  actionLabel: String? = null,
  onAction: () -> Unit = {},
  inline: Boolean = false,
) {
  Surface(
    modifier = (if (inline) modifier else modifier.fillMaxWidth()).semantics { liveRegion = LiveRegionMode.Polite },
    shape = RoundedCornerShape(if (inline) 14.dp else ClawTheme.radii.card),
    color = ClawTheme.colors.surface,
    contentColor = ClawTheme.colors.text,
  ) {
    Row(
      modifier = Modifier.heightIn(min = ClawTheme.spacing.touchTarget).padding(start = 12.dp, end = if (actionLabel == null) 12.dp else 4.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
      if (icon == null) {
        ClawSpinner(contentDescription = null)
      } else {
        Icon(icon, contentDescription = null, modifier = Modifier.size(20.dp), tint = ClawTheme.colors.statusColors(status, neutral = ClawTheme.colors.text).first)
      }
      Text(text, Modifier.weight(1f, fill = !inline).padding(vertical = 8.dp), style = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium, lineHeight = 21.sp))
      actionLabel?.let { ClawTextButton(it, onAction) }
    }
  }
}
