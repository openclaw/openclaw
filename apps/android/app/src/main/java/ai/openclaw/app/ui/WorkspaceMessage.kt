package ai.openclaw.app.ui

import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxSize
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
  actions: (@Composable ColumnScope.() -> Unit)? = null,
) {
  Column(
    modifier =
      modifier
        .fillMaxSize()
        .verticalScroll(rememberScrollState())
        .padding(24.dp)
        .semantics { liveRegion = LiveRegionMode.Polite },
    horizontalAlignment = Alignment.CenterHorizontally,
    verticalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterVertically),
  ) {
    Icon(icon, contentDescription = null, modifier = Modifier.size(iconSize), tint = iconTint)
    Text(
      text = title,
      modifier = Modifier.semantics { heading() },
      style = ClawTheme.type.section.copy(fontSize = 19.sp, lineHeight = 27.5.sp),
      color = ClawTheme.colors.text,
      textAlign = TextAlign.Center,
    )
    detail?.let {
      Text(
        text = it,
        modifier = Modifier.widthIn(max = 306.dp),
        style = ClawTheme.type.label.copy(fontWeight = FontWeight.Normal, lineHeight = 20.3.sp),
        color = ClawTheme.colors.textMuted,
        textAlign = TextAlign.Center,
      )
    }
    actions?.let { Column(Modifier.padding(top = 6.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(18.dp), content = it) }
  }
}
