package ai.openclaw.app.ui

import ai.openclaw.app.GatewaySummaryState
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.i18n.NativeText
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeText
import ai.openclaw.app.i18n.resolveNativeTextResource
import ai.openclaw.app.ui.design.ClawIconBadge
import ai.openclaw.app.ui.design.ClawListItem
import ai.openclaw.app.ui.design.ClawListPanel
import ai.openclaw.app.ui.design.ClawPanel
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawScaffold
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawTextField
import ai.openclaw.app.ui.design.ClawTheme
import android.content.Context
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material3.Icon
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.LifecycleOwner

@Composable
internal fun SettingsDetailScreen(
  viewModel: MainViewModel,
  route: SettingsRoute,
  onBack: () -> Unit,
) {
  when (route) {
    SettingsRoute.Home -> Unit
    SettingsRoute.Profile -> ProfileSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.Voice -> VoiceSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.Agents -> AgentsSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.ProvidersModels -> ProvidersModelsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.Approvals -> ApprovalsSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.CronJobs -> CronJobsSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.Usage -> UsageSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.Skills -> SkillsSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.SystemAgent -> SystemAgentSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.NodesDevices -> NodesDevicesSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.Channels -> ChannelsSettingsScreen(state = viewModel.channelsState.collectAsState().value, isConnected = viewModel.isConnected.collectAsState().value, onRefresh = viewModel::refreshChannels, onBack = onBack)
    SettingsRoute.Terminal -> TerminalSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.Desktop -> DesktopScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.Notifications -> NotificationSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.PhoneCapabilities -> PhoneCapabilitiesScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.Gateway -> GatewaySettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.Appearance -> AppearanceSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.Health -> HealthLogsSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.About -> AboutSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.Licenses -> LicensesSettingsScreen(onBack = onBack)
  }
}

@Composable
private fun ProfileSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val displayName by viewModel.displayName.collectAsState()
  var draft by remember(displayName) { mutableStateOf(displayName.ifBlank { "OpenClaw" }) }

  SettingsDetailFrame(subtitle = nativeString("How this phone appears to OpenClaw."), route = SettingsRoute.Profile, onBack = onBack) {
    ClawPanel(verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs)) {
      ClawTextField(value = draft, onValueChange = { draft = it }, placeholder = nativeString("Device name"))
      ClawPrimaryButton(text = nativeString("Save Profile"), onClick = { viewModel.setDisplayName(draft) }, enabled = draft.isNotBlank())
    }
  }
}

@Composable
internal fun SettingsSelectionCheck() {
  Icon(
    imageVector = Icons.Default.Check,
    contentDescription = nativeString("Selected"),
    modifier = Modifier.size(18.dp),
    tint = ClawTheme.colors.primary,
  )
}

@Composable
internal fun SettingsMessagePanel(
  text: String,
  title: String? = null,
  color: Color = ClawTheme.colors.textMuted,
  spacing: Dp = 3.dp,
  titleStyle: TextStyle = ClawTheme.type.section,
  textStyle: TextStyle = ClawTheme.type.body,
) {
  ClawPanel(verticalArrangement = Arrangement.spacedBy(spacing)) {
    title?.let { Text(text = it, style = titleStyle, color = ClawTheme.colors.text) }
    Text(text = text, style = textStyle, color = color)
  }
}

/** Retain the callback captured for these keys until the observer is replaced. */
@Composable
internal fun RefreshOnResume(
  lifecycleOwner: LifecycleOwner,
  vararg keys: Any?,
  onResume: () -> Unit,
) {
  DisposableEffect(lifecycleOwner, *keys) {
    val observer =
      LifecycleEventObserver { _, event ->
        if (event == Lifecycle.Event.ON_RESUME) onResume()
      }
    lifecycleOwner.lifecycle.addObserver(observer)
    onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
  }
}

/** Refresh once on connection; later changes are refreshed explicitly, never polled by Compose. */
@Composable
internal fun SettingsRefreshOnConnect(
  connected: Boolean,
  onRefresh: () -> Unit,
) {
  LaunchedEffect(connected) {
    if (connected) onRefresh()
  }
}

@Composable
internal fun SettingsRefreshControls(
  connected: Boolean,
  refreshing: Boolean,
  errorText: NativeText?,
  onRefresh: () -> Unit,
  label: String = nativeString("Refresh"),
) {
  ClawSecondaryButton(
    text = if (refreshing) nativeString("Refreshing") else label,
    onClick = onRefresh,
    enabled = connected && !refreshing,
    modifier = Modifier.fillMaxWidth(),
  )
  errorText?.let { error ->
    SettingsMessagePanel(text = error.resolveNativeTextResource(), color = ClawTheme.colors.warning)
  }
}

@Composable
internal fun <T> SettingsSummaryContent(
  state: GatewaySummaryState<T>,
  connected: Boolean,
  disconnectedText: String,
  content: @Composable (T) -> Unit,
) {
  val summary = state.summary
  when {
    !connected -> {
      SettingsMessagePanel(text = disconnectedText)
    }

    summary != null -> {
      content(summary)
    }

    !state.refreshing && state.errorText == null -> {
      SettingsMessagePanel(text = nativeString("Load from gateway"))
    }
  }
}

@Composable
internal fun SettingsDetailFrame(
  route: SettingsRoute,
  subtitle: String,
  onBack: () -> Unit,
  title: String = route.title.resolveNativeText(),
  subtitleTextAlign: TextAlign = TextAlign.Start,
  trailingAction: (@Composable () -> Unit)? = null,
  content: @Composable () -> Unit,
) {
  ClawScaffold(
    contentPadding =
      PaddingValues(
        start = ClawTheme.spacing.sm,
        top = ClawTheme.spacing.xxs,
        end = ClawTheme.spacing.sm,
        bottom = ClawTheme.spacing.xxxs,
      ),
  ) {
    LazyColumn(modifier = Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xs), contentPadding = PaddingValues(bottom = ClawTheme.spacing.xxxs)) {
      item {
        Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs)) {
          ClawPlainIconButton(
            icon = Icons.AutoMirrored.Filled.ArrowBack,
            contentDescription = nativeString("Back"),
            onClick = onBack,
          )
          Text(text = title, style = ClawTheme.type.display, color = ClawTheme.colors.text, modifier = Modifier.weight(1f))
          trailingAction?.invoke()
          ClawIconBadge(route.icon, size = 30.dp, iconSize = 15.dp, color = ClawTheme.colors.surfaceRaised)
        }
      }
      if (subtitle.isNotBlank()) {
        item {
          Text(
            text = subtitle,
            style = ClawTheme.type.body,
            color = ClawTheme.colors.textMuted,
            modifier = Modifier.fillMaxWidth(),
            textAlign = subtitleTextAlign,
          )
        }
      }
      item {
        Column(verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xs)) {
          content()
        }
      }
    }
  }
}

internal data class SettingsToggleRow(
  val title: String,
  val subtitle: String,
  val icon: ImageVector,
  val checked: Boolean,
  val onCheckedChange: (Boolean) -> Unit,
  val enabled: Boolean = true,
)

internal data class SettingsMetric(
  val title: String,
  val value: String,
  val copyable: Boolean = false,
)

internal fun Modifier.copySettingsMetric(
  row: SettingsMetric,
  context: Context,
): Modifier =
  if (row.copyable) {
    clickable(onClickLabel = nativeString("Copy \${row.title}", row.title)) {
      context.copyTextWithConfirmation("OpenClaw ${row.title}", row.value, nativeString("\$title copied", row.title))
    }
  } else {
    this
  }

@Composable
internal fun SettingsTogglePanel(rows: List<SettingsToggleRow>) {
  ClawListPanel(items = rows, contentPadding = PaddingValues(0.dp)) { row ->
    SettingsToggleListRow(row)
  }
}

@Composable
internal fun SettingsToggleListRow(row: SettingsToggleRow) {
  Row(
    modifier =
      Modifier
        .fillMaxWidth()
        .heightIn(min = 56.dp)
        .toggleable(value = row.checked, enabled = row.enabled, role = Role.Switch, onValueChange = row.onCheckedChange)
        .padding(horizontal = 10.dp, vertical = 6.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs),
  ) {
    Icon(imageVector = row.icon, contentDescription = null, modifier = Modifier.size(19.dp), tint = ClawTheme.colors.text)
    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
      Text(text = row.title, style = ClawTheme.type.body, color = ClawTheme.colors.text, maxLines = 1)
      Text(text = row.subtitle, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted, maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
    Switch(checked = row.checked, onCheckedChange = null, modifier = Modifier.minimumInteractiveComponentSize(), enabled = row.enabled)
  }
}

/** These diagnostics have no detail view, so their rows must show complete values. */
@Composable
internal fun SettingsMetricPanel(rows: List<SettingsMetric>) {
  val context = LocalContext.current
  ClawListPanel(items = rows) { row ->
    ClawListItem(
      title = row.title,
      subtitle = row.value,
      metadata = nativeString("Tap to copy").takeIf { row.copyable },
      modifier = Modifier.copySettingsMetric(row, context),
      trailing =
        if (row.copyable) {
          {
            Icon(imageVector = Icons.Default.ContentCopy, contentDescription = null, modifier = Modifier.size(14.dp), tint = ClawTheme.colors.text)
          }
        } else {
          null
        },
    )
  }
}
