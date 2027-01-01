package ai.openclaw.app.ui

import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeText
import ai.openclaw.app.sanitizeSidebarPageOrder
import ai.openclaw.app.ui.design.ClawRowIcon
import ai.openclaw.app.ui.design.ClawTheme
import androidx.annotation.DrawableRes
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.HorizontalDivider
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp
import java.util.Collections
import kotlin.math.sign

internal enum class SidebarDestination(
  val stableId: String,
  @param:DrawableRes private val symbol: Int,
  val settingsRoute: SettingsRoute? = null,
  val tab: Tab? = null,
) {
  Settings(stableId = "settings", symbol = R.drawable.ic_symbol_settings, settingsRoute = SettingsRoute.Home),
  Work(stableId = "work", symbol = R.drawable.ic_symbol_dashboard, tab = Tab.Overview),
  Home(stableId = "home", symbol = R.drawable.ic_symbol_home, tab = Tab.Chat),
  Skills(stableId = "skills", symbol = R.drawable.ic_symbol_book, settingsRoute = SettingsRoute.Skills),
  Threads(stableId = "threads", symbol = R.drawable.ic_symbol_forum, tab = Tab.Sessions),
  Agents(stableId = "agents", symbol = R.drawable.ic_symbol_smart_toy, settingsRoute = SettingsRoute.Agents),
  Automations(stableId = "automations", symbol = R.drawable.ic_symbol_schedule, settingsRoute = SettingsRoute.CronJobs),
  Usage(stableId = "usage", symbol = R.drawable.ic_symbol_bar_chart, settingsRoute = SettingsRoute.Usage),
  Terminal(stableId = "terminal", symbol = R.drawable.ic_symbol_terminal, settingsRoute = SettingsRoute.Terminal),
  Desktop(stableId = "desktop", symbol = R.drawable.ic_symbol_desktop_windows, settingsRoute = SettingsRoute.Desktop),
  ;

  @Composable
  fun icon(): ImageVector = ImageVector.vectorResource(symbol)
}

internal fun SidebarDestination.localizedLabel(): String =
  when (this) {
    SidebarDestination.Work -> nativeString("Overview")
    SidebarDestination.Home -> nativeString("Home")
    SidebarDestination.Threads -> nativeString("Sessions")
    else -> checkNotNull(settingsRoute).title.resolveNativeText()
  }

internal enum class SidebarPagesMenuMode {
  Closed,
  Navigate,
  Edit,
}

internal fun orderedSidebarDestinations(pageIds: List<String>): List<SidebarDestination> {
  val byId = SidebarDestination.entries.associateBy(SidebarDestination::stableId)
  return sanitizeSidebarPageOrder(pageIds).mapNotNull(byId::get)
}

internal fun moveSidebarDestination(
  pageIds: List<String>,
  destinationId: String,
  direction: Int,
  visiblePageIds: Set<String>? = null,
): List<String> {
  val ordered = orderedSidebarDestinations(pageIds).map(SidebarDestination::stableId).toMutableList()
  if (direction == 0) return ordered
  val visibleOrder = ordered.filter { visiblePageIds == null || it in visiblePageIds }
  val fromIndex = visibleOrder.indexOf(destinationId)
  if (fromIndex < 0) return ordered
  val targetId = visibleOrder.getOrNull(fromIndex + direction.sign) ?: return ordered
  // Swap visible slots so hidden pages keep their positions and never consume a drag step.
  Collections.swap(ordered, ordered.indexOf(destinationId), ordered.indexOf(targetId))
  return ordered
}

internal fun updateSidebarDestinationVisibility(
  visibleIds: List<String>,
  destination: SidebarDestination,
  visible: Boolean,
): List<String> {
  val current = visibleIds.toSet()
  if (!visible && destination.stableId in current && current.size == 1) return visibleIds
  val updated = if (visible) current + destination.stableId else current - destination.stableId
  return SidebarDestination.entries.map(SidebarDestination::stableId).filter(updated::contains)
}

@Composable
internal fun SidebarMorePages(
  menuMode: SidebarPagesMenuMode,
  destinations: List<SidebarDestination>,
  visiblePageIds: Set<String>,
  activeDestination: SidebarDestination?,
  onMenuModeChange: (SidebarPagesMenuMode) -> Unit,
  onSelectDestination: (SidebarDestination) -> Unit,
  onVisibilityChange: (SidebarDestination, Boolean) -> Unit,
  onMove: (SidebarDestination, Int) -> Boolean,
  onReset: () -> Unit,
  onDragActiveChange: (Boolean) -> Unit,
) {
  Box(Modifier.testTag("sidebar-pages-menu")) {
    SidebarRow(selected = null, onClick = { onMenuModeChange(SidebarPagesMenuMode.Navigate) }) {
      ClawRowIcon(ImageVector.vectorResource(R.drawable.ic_symbol_grid_view))
      SidebarRowTitle(nativeString("More"), selected = false)
    }
    AppDropdownMenu(
      expanded = menuMode != SidebarPagesMenuMode.Closed,
      onDismissRequest = { onMenuModeChange(SidebarPagesMenuMode.Closed) },
      modifier = Modifier.widthIn(min = 210.dp, max = 340.dp),
      containerColor = ClawTheme.colors.surfaceRaised,
    ) {
      when (menuMode) {
        SidebarPagesMenuMode.Closed -> {}

        SidebarPagesMenuMode.Navigate -> {
          destinations.forEach { destination ->
            SidebarRow(
              selected = destination == activeDestination,
              onClick = {
                onMenuModeChange(SidebarPagesMenuMode.Closed)
                onSelectDestination(destination)
              },
            ) {
              ClawRowIcon(destination.icon())
              SidebarRowTitle(destination.localizedLabel(), selected = destination == activeDestination)
            }
          }
          HorizontalDivider(color = ClawTheme.colors.border)
          SidebarRow(selected = null, onClick = { onMenuModeChange(SidebarPagesMenuMode.Edit) }) {
            ClawRowIcon(ImageVector.vectorResource(R.drawable.ic_symbol_edit))
            SidebarRowTitle(nativeString("Edit pinned items"), selected = false)
          }
        }

        SidebarPagesMenuMode.Edit -> {
          destinations.forEachIndexed { index, destination ->
            key(destination.stableId) {
              val visible = destination.stableId in visiblePageIds
              SidebarNavigationRow(
                destination = destination,
                selected = false,
                pinned = visible,
                onClick = { onVisibilityChange(destination, !visible) },
                canMoveUp = index > 0,
                canMoveDown = index < destinations.lastIndex,
                onMove = { direction -> onMove(destination, direction) },
                onDragActiveChange = onDragActiveChange,
              )
            }
          }
          HorizontalDivider(color = ClawTheme.colors.border)
          SidebarRow(selected = null, onClick = onReset) {
            ClawRowIcon(ImageVector.vectorResource(R.drawable.ic_symbol_refresh))
            SidebarRowTitle(nativeString("Reset pinned items"), selected = false)
          }
        }
      }
    }
  }
}
