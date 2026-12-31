package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeTextResource
import androidx.annotation.DrawableRes
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp

@Composable
internal fun AdvancedSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
  onOpenRoute: (SettingsRoute) -> Unit,
  onOpenTab: (Tab) -> Unit,
) {
  val desktopAvailable by viewModel.desktopObserveAvailable.collectAsState()

  @Composable
  fun Page(
    route: SettingsRoute,
    @DrawableRes icon: Int,
  ) = SettingsRow(route.title.resolveNativeTextResource(), icon = ImageVector.vectorResource(icon), onClick = { onOpenRoute(route) })

  SettingsPage(title = SettingsRoute.Advanced.title.resolveNativeTextResource(), onBack = onBack, maxWidth = 940.dp) {
    SettingsColumns {
      SettingsGroup(settingsGatewayName(viewModel)) {
        Page(SettingsRoute.Channels, R.drawable.ic_symbol_forum)
        Page(SettingsRoute.Health, R.drawable.ic_symbol_monitor_heart)
        SettingsRow(nativeString("Dashboard"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_dashboard), onClick = { onOpenTab(Tab.Dashboard) })
      }
      SettingsGroup(nativeString("Workspace")) {
        Page(SettingsRoute.Agents, R.drawable.ic_symbol_group)
        Page(SettingsRoute.CronJobs, R.drawable.ic_symbol_schedule)
        Page(SettingsRoute.Usage, R.drawable.ic_symbol_bar_chart)
        SettingsRow(nativeString("Files"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_folder), onClick = { onOpenTab(Tab.Files) })
        Page(SettingsRoute.Terminal, R.drawable.ic_symbol_terminal)
        if (SettingsRoute.Desktop.isAvailable(desktopAvailable)) Page(SettingsRoute.Desktop, R.drawable.ic_symbol_desktop_windows)
      }
    }
  }
}
