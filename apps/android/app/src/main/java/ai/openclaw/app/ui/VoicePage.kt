package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawScaffold
import ai.openclaw.app.ui.design.ClawSectionLabel
import ai.openclaw.app.ui.design.ClawSpinner
import ai.openclaw.app.ui.design.ClawSwitch
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.ClawTopBar
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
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
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.LineBreak
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat

private val voicePageWidth = 560.dp
private const val STACKED_ACTIONS_FONT_SCALE = 1.6f
private const val UNAVAILABLE_CONTROL_ALPHA = 0.42f

/** Names the Gateway that owns Talk setup, as the person saved it. */
@Composable
internal fun voiceGatewayName(viewModel: MainViewModel): String {
  val gateways by viewModel.pairedGateways.collectAsState()
  val activeId by viewModel.activeGatewayStableId.collectAsState()
  return gateways.firstOrNull { it.stableId == activeId }?.displayName ?: nativeString("Gateway")
}

@Composable
internal fun voiceAgentName(viewModel: MainViewModel): String {
  val agents by viewModel.gatewayAgents.collectAsState()
  val agentId by viewModel.chatSessionOwnerAgentId.collectAsState()
  return agents.firstOrNull { it.id == agentId }?.name?.takeIf(String::isNotBlank) ?: nativeString("OpenClaw")
}

/** Covers the chat with a voice page in the selected theme, including the system bars. */
@Composable
internal fun VoiceWindow(
  onDismissRequest: () -> Unit,
  content: @Composable () -> Unit,
) {
  AppDialog(
    onDismissRequest = onDismissRequest,
    properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
  ) {
    val view = LocalView.current
    val lightBars = ClawTheme.colors.canvas.luminance() > 0.5f
    LaunchedEffect(view, lightBars) {
      val window = (view.parent as? DialogWindowProvider)?.window ?: return@LaunchedEffect
      WindowCompat.getInsetsController(window, view).apply {
        isAppearanceLightStatusBars = lightBars
        isAppearanceLightNavigationBars = lightBars
      }
    }
    Surface(Modifier.fillMaxSize(), color = ClawTheme.colors.canvas, contentColor = ClawTheme.colors.text) { content() }
  }
}

/** A voice page: one title, rows placed directly on the canvas and optional pinned actions. */
@Composable
internal fun VoicePage(
  title: String,
  onBack: () -> Unit,
  actions: @Composable RowScope.() -> Unit = {},
  footer: (@Composable () -> Unit)? = null,
  centered: Boolean = false,
  fillsPage: Boolean = false,
  content: @Composable ColumnScope.() -> Unit,
) {
  ClawScaffold(contentPadding = PaddingValues(0.dp)) {
    Column(Modifier.fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally) {
      ClawTopBar(title = title, onNavigate = onBack, actions = actions)
      BoxWithConstraints(Modifier.weight(1f).widthIn(max = voicePageWidth).fillMaxWidth()) {
        Column(
          modifier =
            Modifier
              .fillMaxWidth()
              .then(if (fillsPage) Modifier.height(maxHeight) else Modifier.verticalScroll(rememberScrollState()).heightIn(min = maxHeight))
              .padding(start = 8.dp, end = 8.dp, bottom = 12.dp),
          verticalArrangement = if (centered) Arrangement.Center else Arrangement.Top,
          horizontalAlignment = if (centered) Alignment.CenterHorizontally else Alignment.Start,
          content = content,
        )
      }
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

/** Without an [icon] the heading names work in progress. */
@Composable
internal fun VoiceHeading(
  icon: ImageVector?,
  title: String,
  text: String,
  centered: Boolean = false,
) {
  val align = if (centered) TextAlign.Center else TextAlign.Start
  Column(
    modifier = Modifier.widthIn(max = if (centered) 360.dp else Dp.Unspecified).padding(horizontal = 12.dp, vertical = 24.dp),
    horizontalAlignment = if (centered) Alignment.CenterHorizontally else Alignment.Start,
  ) {
    if (icon == null) {
      ClawSpinner(contentDescription = null, modifier = Modifier.padding(bottom = 14.5.dp), size = 32.dp)
    } else {
      Icon(icon, contentDescription = null, modifier = Modifier.padding(bottom = 14.5.dp).size(36.dp), tint = ClawTheme.colors.accent)
    }
    Text(
      text = title,
      modifier = Modifier.semantics { heading() },
      style = ClawTheme.type.display.copy(fontSize = 24.sp, lineHeight = 30.sp, letterSpacing = (-0.6).sp),
      color = ClawTheme.colors.text,
      textAlign = align,
    )
    Text(
      text = text,
      modifier = Modifier.padding(top = 6.5.dp),
      style = if (centered) ClawTheme.type.body.copy(lineBreak = LineBreak.Heading) else ClawTheme.type.body,
      color = ClawTheme.colors.textMuted,
      textAlign = align,
    )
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
