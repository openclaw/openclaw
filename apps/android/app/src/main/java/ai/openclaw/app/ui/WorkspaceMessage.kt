package ai.openclaw.app.ui

import ai.openclaw.app.ui.design.ClawSpinner
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** Fills a Files or hosted page that has nothing to show, with the way out in [actions]. */
@Composable
internal fun WorkspaceMessage(
  title: String,
  icon: ImageVector,
  modifier: Modifier = Modifier,
  detail: String? = null,
  iconSize: Dp = 36.dp,
  iconTint: Color = ClawTheme.colors.textMuted,
  inSheet: Boolean = false,
  verticalAlignment: Alignment.Vertical = Alignment.CenterVertically,
  actions: (@Composable ColumnScope.() -> Unit)? = null,
) {
  WorkspaceBlank(modifier, inSheet, verticalAlignment) {
    Icon(icon, contentDescription = null, modifier = Modifier.size(iconSize), tint = iconTint)
    Text(
      text = title,
      modifier = Modifier.semantics { heading() },
      style = ClawTheme.type.section.copy(fontSize = 19.sp, lineHeight = 27.5.sp),
      color = ClawTheme.colors.text,
      textAlign = TextAlign.Center,
    )
    detail?.let { WorkspaceDetail(it) }
    actions?.let {
      Column(
        modifier = if (inSheet) Modifier else Modifier.padding(top = 6.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(18.dp),
        content = it,
      )
    }
  }
}

/** Says what a page is waiting for while there is nothing older to keep on screen. */
@Composable
internal fun WorkspacePending(
  text: String,
  modifier: Modifier = Modifier,
  inSheet: Boolean = false,
  action: (@Composable () -> Unit)? = null,
) {
  WorkspaceBlank(modifier, inSheet) {
    ClawSpinner(contentDescription = null)
    WorkspaceDetail(text)
    action?.invoke()
  }
}

@Composable
private fun WorkspaceBlank(
  modifier: Modifier,
  inSheet: Boolean,
  verticalAlignment: Alignment.Vertical = Alignment.CenterVertically,
  content: @Composable ColumnScope.() -> Unit,
) {
  Column(
    modifier =
      modifier
        .then(if (inSheet) Modifier.fillMaxWidth().heightIn(min = 260.dp) else Modifier.fillMaxSize())
        .verticalScroll(rememberScrollState())
        .padding(if (inSheet) 28.dp else 24.dp)
        .semantics { liveRegion = LiveRegionMode.Polite },
    horizontalAlignment = Alignment.CenterHorizontally,
    verticalArrangement = Arrangement.spacedBy(if (inSheet) 16.dp else 12.dp, verticalAlignment),
    content = content,
  )
}

@Composable
private fun WorkspaceDetail(text: String) {
  Text(
    text = text,
    modifier = Modifier.widthIn(max = 306.dp),
    style = ClawTheme.type.label.copy(fontWeight = FontWeight.Normal, lineHeight = 20.3.sp),
    color = ClawTheme.colors.textMuted,
    textAlign = TextAlign.Center,
  )
}
