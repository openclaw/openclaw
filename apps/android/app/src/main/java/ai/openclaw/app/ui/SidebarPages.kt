package ai.openclaw.app.ui

import ai.openclaw.app.R
import ai.openclaw.app.defaultSidebarPages
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeText
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import androidx.annotation.DrawableRes
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp

internal enum class SidebarDestination(
  val stableId: String,
  @param:DrawableRes private val symbol: Int,
  val settingsRoute: SettingsRoute? = null,
  val tab: Tab? = null,
  val sessionFilter: SessionFilter? = null,
) {
  Settings(stableId = "settings", symbol = R.drawable.ic_symbol_settings, settingsRoute = SettingsRoute.Home),
  Home(stableId = "home", symbol = R.drawable.ic_symbol_home, tab = Tab.Chat),
  Threads(stableId = "threads", symbol = R.drawable.ic_symbol_forum, tab = Tab.Sessions, sessionFilter = SessionFilter.Recent),
  Automations(stableId = "automations", symbol = R.drawable.ic_symbol_schedule, settingsRoute = SettingsRoute.CronJobs),
  Usage(stableId = "usage", symbol = R.drawable.ic_symbol_bar_chart, settingsRoute = SettingsRoute.Usage),
  Work(stableId = "work", symbol = R.drawable.ic_symbol_dashboard, tab = Tab.Overview),
  Activity(stableId = "activity", symbol = R.drawable.ic_symbol_notifications, tab = Tab.Sessions, sessionFilter = SessionFilter.Activity),
  Files(stableId = "files", symbol = R.drawable.ic_symbol_folder, tab = Tab.Files),
  Terminal(stableId = "terminal", symbol = R.drawable.ic_symbol_terminal, settingsRoute = SettingsRoute.Terminal),
  Desktop(stableId = "desktop", symbol = R.drawable.ic_symbol_desktop_windows, settingsRoute = SettingsRoute.Desktop),
  Agents(stableId = "agents", symbol = R.drawable.ic_symbol_smart_toy, settingsRoute = SettingsRoute.Agents),
  Skills(stableId = "skills", symbol = R.drawable.ic_symbol_book, settingsRoute = SettingsRoute.Skills),
  Plugins(stableId = "plugins", symbol = R.drawable.ic_symbol_extension, settingsRoute = SettingsRoute.Plugins),
  ;

  @Composable
  fun icon(): ImageVector = ImageVector.vectorResource(symbol)
}

internal fun SidebarDestination.localizedLabel(): String =
  when (this) {
    SidebarDestination.Work -> nativeString("Overview")
    SidebarDestination.Home -> nativeString("Home")
    SidebarDestination.Threads -> nativeString("Sessions")
    SidebarDestination.Activity -> nativeString("Activity")
    SidebarDestination.Files -> nativeString("Files")
    else -> checkNotNull(settingsRoute).title.resolveNativeText()
  }

internal fun sidebarPages(desktopObserveAvailable: Boolean): List<SidebarDestination> =
  SidebarDestination.entries.filter {
    it != SidebarDestination.Settings && it != SidebarDestination.Home && it.settingsRoute?.isAvailable(desktopObserveAvailable) != false
  }

internal fun swapSidebarPages(
  pinnedIds: List<String>,
  first: String,
  second: String,
): List<String> =
  pinnedIds.map {
    if (it == first) {
      second
    } else if (it == second) {
      first
    } else {
      it
    }
  }

internal fun toggleSidebarPage(
  pinnedIds: List<String>,
  pageId: String,
): List<String> = if (pageId in pinnedIds) pinnedIds - pageId else pinnedIds + pageId

@Composable
internal fun SidebarPagesSheet(
  destinations: List<SidebarDestination>,
  pinnedIds: List<String>,
  onSelect: (SidebarDestination) -> Unit,
  onPinnedChange: (List<String>) -> Unit,
  onDismiss: () -> Unit,
) {
  var editing by rememberSaveable { mutableStateOf(false) }
  val byId = destinations.associateBy(SidebarDestination::stableId)
  val pinned = pinnedIds.mapNotNull(byId::get)
  ClawSheet(
    title = nativeString("Pages"),
    onDismissRequest = onDismiss,
    modifier = Modifier.testTag("sidebar-pages-sheet"),
    footer = {
      if (editing) {
        if (pinnedIds != defaultSidebarPages) ClawTextButton(nativeString("Reset"), onClick = { onPinnedChange(defaultSidebarPages) })
        ClawPrimaryButton(nativeString("Done"), onClick = { editing = false })
      } else {
        ClawTextButton(nativeString("Edit pages"), onClick = { editing = true })
      }
    },
  ) {
    (pinned + destinations.filterNot(pinned::contains)).forEach { destination ->
      key(destination.stableId) {
        val index = pinned.indexOf(destination)
        val label = destination.localizedLabel()
        Row(verticalAlignment = Alignment.CenterVertically) {
          ClawRow(
            title = label,
            modifier =
              Modifier.weight(1f).semantics {
                if (editing) stateDescription = nativeString(if (index >= 0) "Pinned" else "Not pinned")
              },
            icon = destination.icon(),
            horizontalPadding = 16.dp,
            trailing =
              if (index < 0) {
                null
              } else {
                {
                  Icon(
                    ImageVector.vectorResource(if (editing) R.drawable.ic_symbol_check else R.drawable.ic_symbol_push_pin),
                    contentDescription = nativeString("Pinned").takeUnless { editing },
                    modifier = Modifier.size(18.dp),
                    tint = ClawTheme.colors.textMuted,
                  )
                }
              },
            onClick = { if (editing) onPinnedChange(toggleSidebarPage(pinnedIds, destination.stableId)) else onSelect(destination) },
          )
          if (editing && index >= 0) {
            ClawPlainIconButton(
              icon = ImageVector.vectorResource(R.drawable.ic_symbol_arrow_upward),
              contentDescription = nativeString("Move \$label up", label),
              onClick = { onPinnedChange(swapSidebarPages(pinnedIds, destination.stableId, pinned[index - 1].stableId)) },
              enabled = index > 0,
              iconSize = 20.dp,
            )
            ClawPlainIconButton(
              icon = ImageVector.vectorResource(R.drawable.ic_symbol_arrow_downward),
              contentDescription = nativeString("Move \$label down", label),
              onClick = { onPinnedChange(swapSidebarPages(pinnedIds, destination.stableId, pinned[index + 1].stableId)) },
              enabled = index < pinned.lastIndex,
              iconSize = 20.dp,
            )
          }
        }
      }
    }
  }
}
