package ai.openclaw.app.ui

import ai.openclaw.app.GatewaySummaryState
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.i18n.NativeText
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeText
import ai.openclaw.app.i18n.resolveNativeTextResource
import ai.openclaw.app.ui.design.ClawListItem
import ai.openclaw.app.ui.design.ClawListPanel
import ai.openclaw.app.ui.design.ClawPanel
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.ClawTopBarNavigation
import android.content.Context
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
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
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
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
  onOpenRoute: (SettingsRoute) -> Unit = {},
  onOpenTab: (Tab) -> Unit = {},
  onOpenChat: () -> Unit = {},
  onOpenSidebar: (() -> Unit)? = null,
) {
  when (route) {
    SettingsRoute.Home -> Unit
    SettingsRoute.Profile -> ProfileSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.Chat -> ChatSettingsScreen(viewModel = viewModel, onBack = onBack, onOpenRoute = onOpenRoute)
    SettingsRoute.EndPullShortcut -> EndPullShortcutSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.FollowUps -> FollowUpsSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.Verbosity -> VerbositySettingsScreen(viewModel = viewModel, onBack = onBack, onOpenRoute = onOpenRoute)
    SettingsRoute.Voice -> VoiceSettingsScreen(viewModel = viewModel, onBack = onBack, onOpenPhoneCapabilities = { onOpenRoute(SettingsRoute.PhoneCapabilities) })
    SettingsRoute.Agents -> AgentsSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.ProvidersModels -> ProvidersModelsScreen(viewModel = viewModel, onBack = onBack, onOpenRoute = onOpenRoute)
    SettingsRoute.Approvals -> ApprovalsSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.CronJobs -> CronJobsSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.Usage -> UsageSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.Skills -> SkillsSettingsScreen(viewModel = viewModel, onBack = onBack, navigation = if (onOpenSidebar == null) ClawTopBarNavigation.Back else ClawTopBarNavigation.Menu, onNavigate = onOpenSidebar ?: onBack, onOpenRoute = onOpenRoute)
    SettingsRoute.Plugins -> PluginsSettingsScreen(viewModel = viewModel, onBack = onBack, navigation = if (onOpenSidebar == null) ClawTopBarNavigation.Back else ClawTopBarNavigation.Menu, onNavigate = onOpenSidebar ?: onBack, onOpenRoute = onOpenRoute)
    SettingsRoute.SystemAgent -> SystemAgentSettingsScreen(viewModel = viewModel, onBack = onBack, onOpenGateway = { onOpenRoute(SettingsRoute.Gateway) }, onOpenGatewayAccess = { onOpenRoute(SettingsRoute.GatewayAccess) }, onOpenDashboard = { onOpenTab(Tab.Dashboard) })
    SettingsRoute.NodesDevices -> NodesDevicesSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.Channels -> ChannelsSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.Terminal -> TerminalSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.Desktop -> DesktopScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.Notifications -> NotificationSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.PhoneCapabilities -> PhoneCapabilitiesScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.General -> GeneralSettingsScreen(viewModel = viewModel, onBack = onBack, onOpenRoute = onOpenRoute)
    SettingsRoute.Language -> LanguageSettingsScreen(onBack = onBack)
    SettingsRoute.Gateway -> GatewaySettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.GatewayConnection -> SavedGatewayConnectionScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.SignOut -> SignOutScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.GatewayAccess -> GatewaySettingsScreen(viewModel = viewModel, onBack = onBack, openAccess = true)
    SettingsRoute.Security -> SecuritySettingsScreen(viewModel = viewModel, onBack = onBack, onOpenRoute = onOpenRoute)
    SettingsRoute.Appearance -> AppearanceSettingsScreen(viewModel = viewModel, onBack = onBack, onOpenRoute = onOpenRoute)
    SettingsRoute.ThemeFamily -> ThemeFamilySettingsScreen(viewModel = viewModel, onBack = onBack, onOpenRoute = onOpenRoute)
    SettingsRoute.TextSize -> TextSizeSettingsScreen(viewModel = viewModel, onBack = onBack)
    SettingsRoute.ThemeSync -> ThemeSyncSettingsScreen(viewModel = viewModel, onBack = onBack, onOpenRoute = onOpenRoute)
    SettingsRoute.Advanced -> AdvancedSettingsScreen(viewModel = viewModel, onBack = onBack, onOpenRoute = onOpenRoute, onOpenTab = onOpenTab)
    SettingsRoute.Health -> HealthLogsSettingsScreen(viewModel = viewModel, onBack = onBack, onOpenGateway = { onOpenRoute(SettingsRoute.Gateway) })
    SettingsRoute.About -> AboutSettingsScreen(viewModel = viewModel, onBack = onBack, onOpenRoute = onOpenRoute)
    SettingsRoute.GatewayUpdate -> GatewayUpdateScreen(viewModel = viewModel, onBack = onBack, onOpenRoute = onOpenRoute, onOpenTab = onOpenTab)
    SettingsRoute.Licenses -> LicensesSettingsScreen(onBack = onBack)
  }
}

@Composable
private fun ProfileSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val displayName by viewModel.displayName.collectAsState()
  var draft by rememberSaveable(displayName) { mutableStateOf(displayName) }
  val name = draft.trim()
  val canSave = name.isNotEmpty() && name != displayName
  val notice = remember { SettingsNotice() }
  val saved = nativeString("Device name saved")
  var renamed by rememberSaveable { mutableStateOf(false) }
  val save = {
    viewModel.setDisplayName(name)
    renamed = true
    notice.show(saved)
  }

  SettingsPage(
    title = SettingsRoute.Profile.title.resolveNativeTextResource(),
    onBack = onBack,
    footer = { ClawSecondaryButton(nativeString("Save"), save, enabled = canSave) },
    notice = notice,
  ) {
    SettingsGroup {
      SettingsRow(nativeString("This phone"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_smartphone), detail = "Android")
    }
    SettingsField(
      label = nativeString("Device name"),
      value = draft,
      onValueChange = { draft = it },
      placeholder = nativeString("Device name"),
      error = if (name.isEmpty()) nativeString("Enter a device name.") else null,
      keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Words, imeAction = ImeAction.Done),
      keyboardActions = KeyboardActions(onDone = { if (canSave) save() }),
    )
    val gatewayName = namedGateway(viewModel)
    SettingsNote(
      when {
        renamed -> nativeString("Your Gateway sees this name the next time this phone connects.")
        gatewayName != null -> nativeString("This is the name \$gatewayName sees.", gatewayName)
        else -> nativeString("This is the name your Gateway sees.")
      },
    )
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
  SettingsPage(title = title, onBack = onBack, actions = { trailingAction?.invoke() }) {
    Column(modifier = Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xs)) {
      if (subtitle.isNotBlank()) {
        Text(
          text = subtitle,
          style = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium),
          color = ClawTheme.colors.textMuted,
          modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp),
          textAlign = subtitleTextAlign,
        )
      }
      content()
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
