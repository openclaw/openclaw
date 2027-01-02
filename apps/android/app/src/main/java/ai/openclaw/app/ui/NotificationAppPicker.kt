package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NotificationPackageFilterMode
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.node.DeviceNotificationListenerService
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.vectorResource
import androidx.core.graphics.drawable.toBitmap
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

private const val NOTIFICATION_PICKER_RESULT_LIMIT = 40
private const val NOTIFICATION_FILTER_NAME_LIMIT = 3

data class InstalledApp(
  val label: String,
  val packageName: String,
  val isSystemApp: Boolean,
)

/** Reads launcher, recent-notification, and configured packages for the picker. */
internal fun queryInstalledApps(
  context: Context,
  configuredPackages: Set<String>,
): List<InstalledApp> {
  val packageManager = context.packageManager
  val launcherIntent = Intent(Intent.ACTION_MAIN).apply { addCategory(Intent.CATEGORY_LAUNCHER) }

  val launcherPackages =
    packageManager
      .queryIntentActivities(launcherIntent, PackageManager.MATCH_ALL)
      .asSequence()
      .mapNotNull { it.activityInfo?.packageName }
      .toSet()

  val candidatePackages =
    resolveNotificationCandidatePackages(
      launcherPackages = launcherPackages,
      recentPackages = DeviceNotificationListenerService.recentPackages(context),
      configuredPackages = configuredPackages,
      appPackageName = context.packageName,
    )

  return candidatePackages
    .asSequence()
    .mapNotNull { packageName ->
      runCatching {
        val appInfo = packageManager.getApplicationInfo(packageName, 0)
        val label = packageManager.getApplicationLabel(appInfo).toString().trim()
        InstalledApp(
          label = if (label.isEmpty()) packageName else label,
          packageName = packageName,
          isSystemApp = (appInfo.flags and android.content.pm.ApplicationInfo.FLAG_SYSTEM) != 0,
        )
      }.getOrNull()
    }.sortedWith(compareBy<InstalledApp> { it.label.lowercase() }.thenBy { it.packageName })
    .toList()
}

/** Merges package sources while excluding OpenClaw from its own forwarding filter. */
internal fun resolveNotificationCandidatePackages(
  launcherPackages: Set<String>,
  recentPackages: List<String>,
  configuredPackages: Set<String>,
  appPackageName: String,
): Set<String> {
  val blockedPackage = appPackageName.trim()
  return (configuredPackages.asSequence() + launcherPackages + recentPackages)
    .map { it.trim() }
    .filter { it.isNotEmpty() && it != blockedPackage }
    .toSet()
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

@Composable
internal fun NotificationFilterPage(
  viewModel: MainViewModel,
  onChooseApps: () -> Unit,
  onBack: () -> Unit,
) {
  val context = LocalContext.current
  val mode by viewModel.notificationForwardingMode.collectAsState()
  val packages by viewModel.notificationForwardingPackages.collectAsState()
  val selectedNames = remember(context, packages) { queryInstalledApps(context, packages).filter { it.packageName in packages }.map(InstalledApp::label) }
  SettingsPage(title = nativeString("App filter"), onBack = onBack) {
    SettingsGroup(nativeString("Forwarding mode"), exclusive = true) {
      SettingsRadioRow(
        title = notificationFilterModeLabel(NotificationPackageFilterMode.Allowlist),
        selected = mode == NotificationPackageFilterMode.Allowlist,
        onClick = { viewModel.setNotificationForwardingMode(NotificationPackageFilterMode.Allowlist) },
        detail = nativeString("Forward previews only from selected apps."),
      )
      SettingsRadioRow(
        title = notificationFilterModeLabel(NotificationPackageFilterMode.Blocklist),
        selected = mode == NotificationPackageFilterMode.Blocklist,
        onClick = { viewModel.setNotificationForwardingMode(NotificationPackageFilterMode.Blocklist) },
        detail = nativeString("Skip previews from selected apps."),
      )
    }
    SettingsGroup {
      SettingsRow(
        title = nativeString("Choose apps"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_apps),
        detail = if (packages.isEmpty()) notificationFilterEffect(mode, selectedCount = 0) else selectedAppNames(selectedNames).ifEmpty { null },
        value = packages.size.toString(),
        onClick = onChooseApps,
      )
    }
  }
}

private fun selectedAppNames(names: List<String>): String {
  val shown = names.take(NOTIFICATION_FILTER_NAME_LIMIT).joinToString(", ")
  val hidden = names.size - NOTIFICATION_FILTER_NAME_LIMIT
  return if (hidden > 0) nativeString("\$shown and \$hidden more", shown, hidden) else shown
}

@Composable
internal fun NotificationAppsPage(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val context = LocalContext.current
  val mode by viewModel.notificationForwardingMode.collectAsState()
  val packages by viewModel.notificationForwardingPackages.collectAsState()
  // An app that is switched off stays listed until the page is reopened, so a mistaken tap can be undone in place.
  val listedPackages = remember { packages }
  val installedApps = remember(context) { queryInstalledApps(context, packages) }
  var query by rememberSaveable { mutableStateOf("") }
  var showSystemApps by rememberSaveable { mutableStateOf(false) }
  val matches =
    remember(installedApps, packages, query, showSystemApps) {
      filterNotificationAppsForPicker(
        apps = installedApps,
        selectedPackages = packages + listedPackages,
        query = query,
        showSystemApps = showSystemApps,
      )
    }
  val visibleApps = matches.take(NOTIFICATION_PICKER_RESULT_LIMIT)
  val repeatedLabels =
    remember(installedApps) {
      installedApps
        .groupingBy(InstalledApp::label)
        .eachCount()
        .filterValues { it > 1 }
        .keys
    }

  SettingsPage(
    title = nativeString("Choose apps"),
    onBack = onBack,
    actions = { ClawTextButton(text = nativeString("Done"), onClick = onBack) },
  ) {
    SettingsList {
      SettingsSwitchRow(
        title = nativeString("Show system apps"),
        checked = showSystemApps,
        onCheckedChange = { showSystemApps = it },
        detail = nativeString("Include background packages."),
      )
    }
    SettingsNote(notificationSelectionSummary(packages.size, mode))
    SettingsSearchField(value = query, onValueChange = { query = it }, placeholder = nativeString("Search apps"))
    if (visibleApps.isEmpty()) {
      ClawEmptyState(
        title = nativeString("No matching apps"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_search_off),
        action = if (query.isBlank()) null else ({ ClawSecondaryButton(text = nativeString("Clear search"), onClick = { query = "" }) }),
      )
    }
    SettingsList {
      visibleApps.forEach { app ->
        key(app.packageName) {
          SettingsSwitchRow(
            title = app.label,
            checked = app.packageName in packages,
            onCheckedChange = { selected ->
              viewModel.setNotificationForwardingPackages((if (selected) packages + app.packageName else packages - app.packageName).toList())
            },
            detail = app.packageName.takeIf { app.label in repeatedLabels && app.label != app.packageName },
            leading = { InstalledAppIcon(app.packageName) },
          )
        }
      }
    }
    if (matches.size > visibleApps.size) {
      SettingsNote(nativeString("Showing \${visibleApps.size} of \${matches.size}. Refine search for more.", visibleApps.size, matches.size))
    }
  }
}

private fun notificationSelectionSummary(
  selectedCount: Int,
  mode: NotificationPackageFilterMode,
): String {
  val count = if (selectedCount == 1) nativeString("1 app selected") else nativeString("\$selectedCount apps selected", selectedCount)
  return listOf(count, notificationFilterModeLabel(mode)).joinToString(" · ")
}

@Composable
private fun InstalledAppIcon(packageName: String) {
  val context = LocalContext.current
  val size = with(LocalDensity.current) { ClawTheme.spacing.rowIcon.roundToPx() }
  val icon by produceState<ImageBitmap?>(initialValue = null, packageName, size) {
    value =
      withContext(Dispatchers.IO) {
        runCatching {
          context.packageManager
            .getApplicationIcon(packageName)
            .toBitmap(size, size)
            .asImageBitmap()
        }.getOrNull()
      }
  }
  icon?.let { Image(bitmap = it, contentDescription = null, modifier = Modifier.size(ClawTheme.spacing.rowIcon)) }
}
