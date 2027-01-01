package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NotificationPackageFilterMode
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.hasPermission
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.node.DeviceNotificationListenerService
import ai.openclaw.app.ui.design.ClawPanel
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawSegmentedControl
import ai.openclaw.app.ui.design.ClawSeparatedColumn
import ai.openclaw.app.ui.design.ClawTextBadge
import ai.openclaw.app.ui.design.ClawTextField
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.badgeInitials
import android.Manifest
import android.content.Context
import android.content.Intent
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Bolt
import androidx.compose.material.icons.filled.Notifications
import androidx.compose.material.icons.filled.Storage
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlinx.coroutines.launch
import java.util.Locale

private const val NOTIFICATION_PICKER_RESULT_LIMIT = 40

@Composable
internal fun NotificationSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val context = LocalContext.current
  val lifecycleOwner = LocalLifecycleOwner.current
  val enabled by viewModel.notificationForwardingEnabled.collectAsState()
  val mode by viewModel.notificationForwardingMode.collectAsState()
  val packages by viewModel.notificationForwardingPackages.collectAsState()
  val quietEnabled by viewModel.notificationForwardingQuietHoursEnabled.collectAsState()
  val quietStart by viewModel.notificationForwardingQuietStart.collectAsState()
  val quietEnd by viewModel.notificationForwardingQuietEnd.collectAsState()
  val maxEventsPerMinute by viewModel.notificationForwardingMaxEventsPerMinute.collectAsState()
  val modeLabel = if (mode == NotificationPackageFilterMode.Blocklist) nativeString("Blocklist") else nativeString("Allowlist")
  val installedApps = remember(context, packages) { queryInstalledApps(context, packages) }
  var notificationPickerExpanded by remember { mutableStateOf(false) }
  var notificationAppSearch by remember { mutableStateOf("") }
  var notificationShowSystemApps by remember { mutableStateOf(false) }
  val filteredApps =
    remember(installedApps, packages, notificationAppSearch, notificationShowSystemApps) {
      filterNotificationAppsForPicker(
        apps = installedApps,
        selectedPackages = packages,
        query = notificationAppSearch,
        showSystemApps = notificationShowSystemApps,
      )
    }
  var listenerEnabled by remember { mutableStateOf(DeviceNotificationListenerService.isAccessEnabled(context)) }
  val sessions by viewModel.chatSessions.collectAsState()
  val activeGatewayStableId by viewModel.activeGatewayStableId.collectAsState()
  var alertSessionKey by remember(activeGatewayStableId) { mutableStateOf(viewModel.notificationForwardingSessionKey()) }

  RefreshOnResume(lifecycleOwner, context) {
    listenerEnabled = DeviceNotificationListenerService.isAccessEnabled(context)
  }

  val notificationPermissionLauncher =
    rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
      viewModel.setNotificationForwardingEnabled(granted && DeviceNotificationListenerService.isAccessEnabled(context))
    }

  fun setForwarding(checked: Boolean) {
    if (!checked) {
      viewModel.setNotificationForwardingEnabled(false)
      return
    }
    listenerEnabled = DeviceNotificationListenerService.isAccessEnabled(context)
    if (!listenerEnabled) {
      openNotificationListenerSettings(context)
      return
    }
    if (Build.VERSION.SDK_INT >= 33 && !context.hasPermission(Manifest.permission.POST_NOTIFICATIONS)) {
      notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
    } else {
      viewModel.setNotificationForwardingEnabled(true)
    }
  }

  SettingsDetailFrame(subtitle = nativeString("Choose what reaches OpenClaw."), route = SettingsRoute.Notifications, onBack = onBack) {
    SettingsTogglePanel(
      rows =
        listOf(
          SettingsToggleRow(
            nativeString("Forward Notifications"),
            when (mode) {
              NotificationPackageFilterMode.Blocklist -> nativeString("Send alert previews from unblocked apps to OpenClaw.")
              NotificationPackageFilterMode.Allowlist -> nativeString("Send alert previews only from apps you choose.")
            },
            Icons.Default.Notifications,
            enabled,
            ::setForwarding,
          ),
          SettingsToggleRow(
            nativeString("Quiet Hours"),
            nativeString("\$quietStart to \$quietEnd", quietStart, quietEnd),
            Icons.Default.Bolt,
            quietEnabled,
            onCheckedChange = { checked ->
              viewModel.setNotificationForwardingQuietHours(enabled = checked, start = quietStart, end = quietEnd)
            },
          ),
        ),
    )
    SettingsMetricPanel(
      rows =
        listOf(
          SettingsMetric(nativeString("Policy"), modeLabel),
          SettingsMetric(nativeString("Selected Apps"), packages.size.toString()),
          SettingsMetric(nativeString("Rate Limit"), "$maxEventsPerMinute/min"),
          SettingsMetric(nativeString("Access"), if (listenerEnabled) nativeString("Granted") else nativeString("Setup")),
        ),
    )
    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
      ClawSecondaryButton(
        text = if (listenerEnabled) nativeString("Check Access") else nativeString("Open System Access"),
        onClick = {
          openNotificationListenerSettings(context)
        },
        modifier = Modifier.weight(1f),
      )
    }
    ClawPanel(verticalArrangement = Arrangement.spacedBy(8.dp)) {
      Text(text = nativeString("Forwarding Mode"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
      ClawSegmentedControl(
        options = listOf(NotificationPackageFilterMode.Blocklist, NotificationPackageFilterMode.Allowlist),
        selected = mode,
        onSelect = viewModel::setNotificationForwardingMode,
        optionLabel = { if (it == NotificationPackageFilterMode.Blocklist) nativeString("Blocklist") else nativeString("Allowlist") },
      )
    }
    NotificationPackagePickerPanel(
      mode = mode,
      selectedPackages = packages,
      apps = filteredApps,
      search = notificationAppSearch,
      showSystemApps = notificationShowSystemApps,
      expanded = notificationPickerExpanded,
      onSearchChange = { notificationAppSearch = it },
      onShowSystemAppsChange = { notificationShowSystemApps = it },
      onExpandedChange = { notificationPickerExpanded = it },
      onPackageSelectionChange = { packageName, selected ->
        viewModel.setNotificationForwardingPackages(
          (if (selected) packages + packageName else packages - packageName).toList(),
        )
      },
    )
    if (activeGatewayStableId != null) {
      NotificationDestinationPanel(
        sessions = sessions,
        selectedKey = alertSessionKey,
        onSelectedKeyChange = { key ->
          viewModel.setNotificationForwardingSessionKey(key)
          alertSessionKey = viewModel.notificationForwardingSessionKey()
        },
      )
    }
  }
}

private fun subagentTitle(key: String): String? {
  val token = key.substringAfterLast(':')
  if (":subagent:" !in key || !uuidPattern.matches(token)) return null
  val shortId = token.take(8).uppercase(Locale.ROOT)
  return nativeString("Subagent · \$shortId", shortId)
}

private val uuidPattern = Regex("[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")

@Composable
private fun NotificationDestinationPanel(
  sessions: List<ChatSessionEntry>,
  selectedKey: String?,
  onSelectedKeyChange: (String?) -> Unit,
) {
  var expanded by remember { mutableStateOf(false) }
  val mainThread = nativeString("Main thread")
  val threadTitle: (ChatSessionEntry) -> String = { session ->
    sessionPresentationTitle(session) {
      if (isHomeSession(session.key, session)) mainThread else subagentTitle(session.key) ?: session.key
    }
  }
  val selectedTitle = selectedKey?.let { key -> sessions.firstOrNull { it.key == key }?.let(threadTitle) ?: key }
  ClawPanel(verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs)) {
    Text(text = nativeString("Send Alerts To"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
    Text(text = selectedTitle ?: mainThread, style = ClawTheme.type.body, color = ClawTheme.colors.textMuted)
    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
      Box(modifier = Modifier.weight(1f)) {
        ClawSecondaryButton(
          text = nativeString("Choose Thread"),
          onClick = { expanded = true },
          modifier = Modifier.fillMaxWidth(),
          enabled = sessions.isNotEmpty(),
        )
        FoldAwareDropdownMenu(
          expanded = expanded,
          onDismissRequest = { expanded = false },
          items =
            sessions.map { session ->
              FoldAwareMenuItem(session.key, threadTitle(session), {
                expanded = false
                onSelectedKeyChange(session.key)
              })
            },
        )
      }
      if (selectedKey != null) {
        ClawSecondaryButton(text = nativeString("Use Main Thread"), onClick = { onSelectedKeyChange(null) }, modifier = Modifier.weight(1f))
      }
    }
  }
}

@Composable
private fun NotificationPackagePickerPanel(
  mode: NotificationPackageFilterMode,
  selectedPackages: Set<String>,
  apps: List<InstalledApp>,
  search: String,
  showSystemApps: Boolean,
  expanded: Boolean,
  onSearchChange: (String) -> Unit,
  onShowSystemAppsChange: (Boolean) -> Unit,
  onExpandedChange: (Boolean) -> Unit,
  onPackageSelectionChange: (String, Boolean) -> Unit,
) {
  val visibleApps = apps.take(NOTIFICATION_PICKER_RESULT_LIMIT)
  ClawPanel(verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs)) {
    Text(text = nativeString("App Filter"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
    Text(
      text = notificationPackageSelectionSummary(mode = mode, selectedCount = selectedPackages.size),
      style = ClawTheme.type.body,
      color = ClawTheme.colors.textMuted,
    )
    ClawSecondaryButton(
      text = if (expanded) nativeString("Close App Picker") else nativeString("Open App Picker"),
      onClick = { onExpandedChange(!expanded) },
      modifier = Modifier.fillMaxWidth(),
    )
    if (expanded) {
      ClawTextField(value = search, onValueChange = onSearchChange, placeholder = nativeString("Search apps"))
      SettingsToggleListRow(
        SettingsToggleRow(
          title = nativeString("Show System Apps"),
          subtitle = nativeString("Include Android and background packages."),
          icon = Icons.Default.Storage,
          checked = showSystemApps,
          onCheckedChange = onShowSystemAppsChange,
        ),
      )
      if (visibleApps.isEmpty()) {
        Text(text = nativeString("No matching apps."), style = ClawTheme.type.body, color = ClawTheme.colors.textMuted)
      } else {
        ClawSeparatedColumn(items = visibleApps) { app ->
          NotificationPackageAppRow(
            app = app,
            selected = selectedPackages.contains(app.packageName),
            onSelectedChange = { selected -> onPackageSelectionChange(app.packageName, selected) },
          )
        }
        if (apps.size > visibleApps.size) {
          Text(
            text = nativeString("Showing \${visibleApps.size} of \${apps.size}. Refine search for more.", visibleApps.size, apps.size),
            style = ClawTheme.type.caption,
            color = ClawTheme.colors.textMuted,
          )
        }
      }
    }
  }
}

@Composable
private fun NotificationPackageAppRow(
  app: InstalledApp,
  selected: Boolean,
  onSelectedChange: (Boolean) -> Unit,
) {
  Row(
    modifier =
      Modifier
        .fillMaxWidth()
        .heightIn(min = ClawTheme.spacing.row)
        .toggleable(value = selected, role = Role.Switch, onValueChange = onSelectedChange)
        .padding(vertical = 6.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs),
  ) {
    ClawTextBadge(text = notificationAppBadge(app.label), modifier = Modifier.clearAndSetSemantics {})
    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
      Text(
        text = app.label,
        style = ClawTheme.type.body,
        color = ClawTheme.colors.text,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
      )
      Text(
        text = app.packageName,
        style = ClawTheme.type.caption,
        color = ClawTheme.colors.textMuted,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
      )
    }
    Switch(checked = selected, onCheckedChange = null, modifier = Modifier.minimumInteractiveComponentSize())
  }
}

/** Applies query/system visibility rules while always preserving selected packages. */
internal fun filterNotificationAppsForPicker(
  apps: List<InstalledApp>,
  selectedPackages: Set<String>,
  query: String,
  showSystemApps: Boolean,
): List<InstalledApp> {
  val normalizedQuery = query.trim().lowercase()
  return apps.filter { app ->
    val selected = app.packageName in selectedPackages
    val visibleByType = showSystemApps || !app.isSystemApp || selected
    val visibleBySearch =
      normalizedQuery.isEmpty() ||
        app.label.lowercase().contains(normalizedQuery) ||
        app.packageName.lowercase().contains(normalizedQuery)
    visibleByType && visibleBySearch
  }
}

private fun notificationPackageSelectionSummary(
  mode: NotificationPackageFilterMode,
  selectedCount: Int,
): String =
  when (mode) {
    NotificationPackageFilterMode.Allowlist -> {
      if (selectedCount == 0) {
        nativeString("No apps selected. Nothing forwards until you add apps.")
      } else if (selectedCount == 1) {
        nativeString("\$selectedCount app allowed to forward.", selectedCount)
      } else {
        nativeString("\$selectedCount apps allowed to forward.", selectedCount)
      }
    }

    NotificationPackageFilterMode.Blocklist -> {
      if (selectedCount == 0) {
        nativeString("No apps blocked. Apps can forward unless you add blocks.")
      } else if (selectedCount == 1) {
        nativeString("\$selectedCount app blocked from forwarding.", selectedCount)
      } else {
        nativeString("\$selectedCount apps blocked from forwarding.", selectedCount)
      }
    }
  }

private fun notificationAppBadge(label: String): String = badgeInitials(label.replace('.', ' '), fallback = "A")

internal fun openNotificationListenerSettings(context: Context) {
  val intent = Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
  context.startActivity(intent)
}
