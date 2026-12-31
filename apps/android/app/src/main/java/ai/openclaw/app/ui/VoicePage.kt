package ai.openclaw.app.ui

import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawScaffold
import ai.openclaw.app.ui.design.ClawSectionLabel
import ai.openclaw.app.ui.design.ClawSwitch
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.ClawTopBar
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

private val voicePageWidth = 560.dp
private const val STACKED_ACTIONS_FONT_SCALE = 1.6f
private const val UNAVAILABLE_CONTROL_ALPHA = 0.42f

/** A voice page: one title, rows placed directly on the canvas and optional pinned actions. */
@Composable
internal fun VoicePage(
  title: String,
  onBack: () -> Unit,
  actions: @Composable RowScope.() -> Unit = {},
  footer: (@Composable () -> Unit)? = null,
  content: @Composable ColumnScope.() -> Unit,
) {
  ClawScaffold(contentPadding = PaddingValues(0.dp)) {
    Column(Modifier.fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally) {
      ClawTopBar(title = title, onNavigate = onBack, actions = actions)
      Column(
        modifier =
          Modifier
            .weight(1f)
            .widthIn(max = voicePageWidth)
            .fillMaxWidth()
            .verticalScroll(rememberScrollState())
            .padding(start = 8.dp, end = 8.dp, bottom = 12.dp),
        content = content,
      )
      footer?.invoke()
    }
  }
}

/** One action fills the width. Two sit at opposite ends and stack when the text is large. */
@Composable
internal fun VoiceFooter(
  secondary: (@Composable (Modifier) -> Unit)? = null,
  primary: @Composable (Modifier) -> Unit,
) {
  val area =
    Modifier
      .widthIn(max = voicePageWidth)
      .fillMaxWidth()
      .padding(start = 16.dp, top = 12.dp, end = 16.dp, bottom = 16.dp)
  if (secondary == null || LocalDensity.current.fontScale >= STACKED_ACTIONS_FONT_SCALE) {
    Column(area, verticalArrangement = Arrangement.spacedBy(8.dp)) {
      primary(Modifier.fillMaxWidth())
      secondary?.invoke(Modifier.fillMaxWidth())
    }
  } else {
    Row(area, horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
      secondary(Modifier)
      primary(Modifier)
    }
  }
}

@Composable
internal fun VoiceSectionLabel(title: String) {
  ClawSectionLabel(title, Modifier.padding(start = 12.dp, top = 18.dp, end = 12.dp, bottom = 6.dp))
}

@Composable
internal fun VoiceHeading(
  icon: ImageVector,
  title: String,
  text: String,
) {
  Column(Modifier.padding(horizontal = 12.dp, vertical = 24.dp)) {
    Icon(icon, contentDescription = null, modifier = Modifier.padding(bottom = 14.5.dp).size(36.dp), tint = ClawTheme.colors.accent)
    Text(
      text = title,
      modifier = Modifier.semantics { heading() },
      style = ClawTheme.type.display.copy(fontSize = 24.sp, lineHeight = 30.sp, letterSpacing = (-0.6).sp),
      color = ClawTheme.colors.text,
    )
    Text(text, Modifier.padding(top = 6.5.dp), style = ClawTheme.type.body, color = ClawTheme.colors.textMuted)
  }
}

/** States one fact about the page. It has no action of its own. */
@Composable
internal fun VoiceNotice(
  text: String,
  icon: ImageVector,
  modifier: Modifier = Modifier,
) {
  Surface(modifier = modifier, shape = RoundedCornerShape(ClawTheme.radii.card), color = ClawTheme.colors.surface, contentColor = ClawTheme.colors.text) {
    Row(
      modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite }.padding(horizontal = 12.dp, vertical = 16.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
      Icon(icon, contentDescription = null, modifier = Modifier.size(20.dp))
      Text(text, style = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium, lineHeight = 21.sp))
    }
  }
}

@Composable
internal fun VoiceSwitchRow(
  title: String,
  checked: Boolean,
  onCheckedChange: (Boolean) -> Unit,
  detail: String? = null,
  icon: ImageVector? = null,
) {
  ClawRow(
    title = title,
    detail = detail,
    icon = icon,
    modifier =
      Modifier
        .clip(RoundedCornerShape(ClawTheme.radii.card))
        .toggleable(value = checked, role = Role.Switch, onValueChange = onCheckedChange),
    trailing = { ClawSwitch(checked = checked, onCheckedChange = null) },
  )
}

/** Names what is missing at readable contrast; only the icon and control look inactive. */
@Composable
internal fun VoiceUnavailableRow(
  title: String,
  detail: String,
  icon: ImageVector? = null,
  control: (@Composable () -> Unit)? = null,
) {
  Row(
    modifier =
      Modifier
        .fillMaxWidth()
        .semantics(mergeDescendants = true) { disabled() }
        .heightIn(min = ClawTheme.spacing.row)
        .padding(12.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(16.dp),
  ) {
    icon?.let {
      Icon(
        imageVector = it,
        contentDescription = null,
        modifier = Modifier.alpha(UNAVAILABLE_CONTROL_ALPHA).padding(horizontal = 1.dp).size(ClawTheme.spacing.rowIcon),
        tint = ClawTheme.colors.textMuted,
      )
    }
    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
      Text(title, style = ClawTheme.type.body, color = ClawTheme.colors.textMuted)
      Text(detail, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
    }
    control?.invoke()
  }
}
