package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NotificationPackageFilterMode
import ai.openclaw.app.R
import ai.openclaw.app.hasPermission
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.node.DeviceNotificationListenerService
import ai.openclaw.app.parseLocalHourMinute
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTheme
import android.Manifest
import android.content.Context
import android.content.Intent
import android.os.Build
import android.provider.Settings
import android.text.format.DateFormat
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp
import androidx.core.app.NotificationManagerCompat
import androidx.lifecycle.compose.LocalLifecycleOwner
import java.time.LocalTime
import java.time.format.DateTimeFormatter
import java.util.Locale

private enum class NotificationSettingsPage {
  Access,
  Filter,
  Apps,
  Destination,
}

/** What Android currently lets OpenClaw do with notifications; reading and posting are granted separately. */
private data class NotificationAccess(
  val canRead: Boolean,
  val canPost: Boolean,
)

private fun readNotificationAccess(context: Context): NotificationAccess =
  NotificationAccess(
    canRead = DeviceNotificationListenerService.isAccessEnabled(context),
    canPost = NotificationManagerCompat.from(context).areNotificationsEnabled(),
  )

@Composable
internal fun NotificationSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val context = LocalContext.current
  var pages by rememberSaveable { mutableStateOf(emptyList<NotificationSettingsPage>()) }
  var access by remember { mutableStateOf(readNotificationAccess(context)) }
  val page = pages.lastOrNull()
  val pageState = rememberSaveableStateHolder()
  val closePage = {
    if (page == NotificationSettingsPage.Destination) pageState.removeState(page.name)
    pages = pages.dropLast(1)
  }
  val openPage = { next: NotificationSettingsPage -> pages = pages + next }

  RefreshOnResume(LocalLifecycleOwner.current, context) { access = readNotificationAccess(context) }
  BackHandler(enabled = page != null, onBack = closePage)

  pageState.SaveableStateProvider(page?.name ?: "home") {
    when (page) {
      null -> NotificationHomePage(viewModel, access, onAccessChange = { access = it }, onOpen = openPage, onBack = onBack)
      NotificationSettingsPage.Access -> NotificationAccessPage(rememberActiveGatewayName(viewModel), access, onAccessChange = { access = it }, onBack = closePage)
      NotificationSettingsPage.Filter -> NotificationFilterPage(viewModel, onChooseApps = { openPage(NotificationSettingsPage.Apps) }, onBack = closePage)
      NotificationSettingsPage.Apps -> NotificationAppsPage(viewModel, onBack = closePage)
      NotificationSettingsPage.Destination -> NotificationDestinationPage(viewModel, onBack = closePage)
    }
  }
}

@Composable
private fun NotificationHomePage(
  viewModel: MainViewModel,
  access: NotificationAccess,
  onAccessChange: (NotificationAccess) -> Unit,
  onOpen: (NotificationSettingsPage) -> Unit,
  onBack: () -> Unit,
) {
  val context = LocalContext.current
  val locale = LocalConfiguration.current.locales[0]
  val enabled by viewModel.notificationForwardingEnabled.collectAsState()
  val mode by viewModel.notificationForwardingMode.collectAsState()
  val packages by viewModel.notificationForwardingPackages.collectAsState()
  val quietEnabled by viewModel.notificationForwardingQuietHoursEnabled.collectAsState()
  val quietStart by viewModel.notificationForwardingQuietStart.collectAsState()
  val quietEnd by viewModel.notificationForwardingQuietEnd.collectAsState()
  val maxEventsPerMinute by viewModel.notificationForwardingMaxEventsPerMinute.collectAsState()
  val activeGatewayStableId by viewModel.activeGatewayStableId.collectAsState()

  val notificationPermissionLauncher =
    rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
      val current = readNotificationAccess(context)
      onAccessChange(current)
      viewModel.setNotificationForwardingEnabled(granted && current.canRead)
    }

  fun setForwarding(checked: Boolean) {
    if (!checked) {
      viewModel.setNotificationForwardingEnabled(false)
      return
    }
    val current = readNotificationAccess(context)
    onAccessChange(current)
    if (!current.canRead) {
      openNotificationListenerSettings(context)
      return
    }
    if (Build.VERSION.SDK_INT >= 33 && !context.hasPermission(Manifest.permission.POST_NOTIFICATIONS)) {
      notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
    } else {
      viewModel.setNotificationForwardingEnabled(true)
    }
  }

  SettingsPage(title = nativeString("Notifications"), onBack = onBack) {
    SettingsGroup(nativeString("From other apps")) {
      SettingsSwitchRow(
        title = nativeString("Forward previews to Gateway"),
        checked = enabled,
        onCheckedChange = ::setForwarding,
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_notifications_active),
      )
      if (enabled && !access.canRead) {
        ClawStatusStrip(
          text = nativeString("Notification access required"),
          modifier = Modifier.settingsGroupStrip(),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_lock),
          actionLabel = nativeString("Set up"),
          onAction = { onOpen(NotificationSettingsPage.Access) },
        )
      }
      SettingsRow(
        title = nativeString("Notification access"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_verified_user),
        value = if (access.canRead) nativeString("Granted") else nativeString("Off"),
        onClick = { onOpen(NotificationSettingsPage.Access) },
      )
    }
    SettingsGroup(nativeString("Forwarding")) {
      SettingsRow(
        title = nativeString("App filter"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_filter_list),
        detail = notificationFilterEffect(mode, packages.size),
        value = notificationFilterModeLabel(mode),
        onClick = { onOpen(NotificationSettingsPage.Filter) },
      )
      SettingsRow(
        title = nativeString("Choose apps"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_apps),
        value = packages.size.toString(),
        onClick = { onOpen(NotificationSettingsPage.Apps) },
      )
      SettingsSwitchRow(
        title = nativeString("Quiet hours"),
        checked = quietEnabled,
        onCheckedChange = { checked -> viewModel.setNotificationForwardingQuietHours(enabled = checked, start = quietStart, end = quietEnd) },
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_bedtime),
        detail = quietHoursLabel(quietStart, quietEnd, DateFormat.is24HourFormat(context), locale),
      )
      SettingsRow(
        title = nativeString("Rate limit"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_speed),
        value = nativeString("\$maxEventsPerMinute/min", maxEventsPerMinute),
      )
    }
    SettingsGroup(nativeString("Alerts")) {
      if (activeGatewayStableId != null) {
        NotificationDestinationRow(viewModel, onClick = { onOpen(NotificationSettingsPage.Destination) })
      }
      SettingsRow(
        title = nativeString("Android notifications"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_settings),
        detail = nativeString("Allow OpenClaw to post alerts"),
        onClick = { onOpen(NotificationSettingsPage.Access) },
      )
    }
  }
}

@Composable
private fun NotificationAccessPage(
  gatewayName: String,
  access: NotificationAccess,
  onAccessChange: (NotificationAccess) -> Unit,
  onBack: () -> Unit,
) {
  val context = LocalContext.current
  val notice = remember { SettingsNotice() }
  SettingsPage(title = nativeString("Notification access"), onBack = onBack, notice = notice) {
    SettingsGroup {
      SettingsRow(
        title = nativeString("Read notifications"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_admin_panel_settings),
        detail = nativeString("Special access"),
        value = if (access.canRead) nativeString("Granted") else nativeString("Required"),
      )
    }
    SettingsCopy(nativeString("OpenClaw can read other apps’ notifications. Your filter controls which previews reach \$gatewayName.", gatewayName))
    Row(
      modifier = Modifier.fillMaxWidth().padding(start = 12.dp, top = 6.dp, end = 12.dp, bottom = 12.dp),
      horizontalArrangement = Arrangement.End,
    ) {
      if (access.canRead) {
        ClawSecondaryButton(
          text = nativeString("Check access"),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_refresh),
          onClick = {
            val current = readNotificationAccess(context)
            onAccessChange(current)
            if (current.canRead) notice.show(nativeString("Access granted"))
          },
        )
      } else {
        ClawSecondaryButton(
          text = nativeString("Open system access"),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_open_in_new),
          onClick = { openNotificationListenerSettings(context) },
        )
      }
    }
    SettingsGroup {
      SettingsRow(
        title = nativeString("Post OpenClaw alerts"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_notifications),
        detail = if (access.canPost) nativeString("Allowed") else nativeString("Not allowed"),
        onClick = { openAppNotificationSettings(context) },
        trailing = {
          Icon(
            ImageVector.vectorResource(R.drawable.ic_symbol_open_in_new),
            contentDescription = null,
            modifier = Modifier.size(20.dp),
            tint = ClawTheme.colors.textMuted,
          )
        },
      )
    }
  }
}

internal fun notificationFilterModeLabel(mode: NotificationPackageFilterMode): String =
  when (mode) {
    NotificationPackageFilterMode.Allowlist -> nativeString("Allowlist")
    NotificationPackageFilterMode.Blocklist -> nativeString("Blocklist")
  }

/** An empty allowlist forwards nothing, while an empty blocklist forwards everything. */
internal fun notificationFilterEffect(
  mode: NotificationPackageFilterMode,
  selectedCount: Int,
): String =
  when (mode) {
    NotificationPackageFilterMode.Allowlist -> {
      if (selectedCount == 0) nativeString("No previews will be forwarded.") else nativeString("Only selected apps can forward previews.")
    }

    NotificationPackageFilterMode.Blocklist -> {
      if (selectedCount == 0) nativeString("No apps are blocked.") else nativeString("Selected apps can’t forward previews.")
    }
  }

internal fun quietHoursLabel(
  start: String,
  end: String,
  use24Hour: Boolean,
  locale: Locale,
): String {
  val formatter = quietHoursFormatter(use24Hour, locale)

  fun label(value: String): String = parseLocalHourMinute(value)?.let { LocalTime.of(it / 60, it % 60).format(formatter) } ?: value
  return nativeString("\$start – \$end", label(start), label(end))
}

private fun quietHoursFormatter(
  use24Hour: Boolean,
  locale: Locale,
): DateTimeFormatter = DateTimeFormatter.ofPattern(if (use24Hour) "HH:mm" else "h:mm a", locale)

internal fun openNotificationListenerSettings(context: Context) {
  context.startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
}

private fun openAppNotificationSettings(context: Context) {
  context.startActivity(
    Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
      .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
  )
}
