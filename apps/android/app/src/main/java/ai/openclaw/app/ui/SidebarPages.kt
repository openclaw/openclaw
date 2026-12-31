package ai.openclaw.app.ui

import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeText
import ai.openclaw.app.sanitizeSidebarPageOrder
import ai.openclaw.app.ui.design.ClawIcons
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.flow.map
import java.util.Collections
import kotlin.math.sign

internal enum class SidebarDestination(
  val stableId: String,
  val settingsRoute: SettingsRoute? = null,
  val tab: Tab? = null,
  val icon: ImageVector = checkNotNull(settingsRoute).icon,
) {
  Settings(stableId = "settings", settingsRoute = SettingsRoute.Home),
  Work(stableId = "work", tab = Tab.Overview, icon = ClawIcons.Overview),
  Home(stableId = "home", tab = Tab.Chat, icon = ClawIcons.Chat),
  Skills(stableId = "skills", settingsRoute = SettingsRoute.Skills),
  Plugins(stableId = "plugins", settingsRoute = SettingsRoute.Plugins),
  Threads(stableId = "threads", tab = Tab.Sessions, icon = ClawIcons.Threads),
  Agents(stableId = "agents", settingsRoute = SettingsRoute.Agents),
  Automations(stableId = "automations", settingsRoute = SettingsRoute.CronJobs),
  Usage(stableId = "usage", settingsRoute = SettingsRoute.Usage),
  Terminal(stableId = "terminal", settingsRoute = SettingsRoute.Terminal),
  Desktop(stableId = "desktop", settingsRoute = SettingsRoute.Desktop),
}

internal fun SidebarDestination.localizedLabel(): String =
  when (this) {
    SidebarDestination.Work -> nativeString("Overview")
    SidebarDestination.Home -> nativeString("Home")
    SidebarDestination.Threads -> nativeString("Threads")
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
internal fun SidebarPagesHeader(
  expanded: Boolean,
  menuMode: SidebarPagesMenuMode,
  destinations: List<SidebarDestination>,
  visiblePageIds: Set<String>,
  activeDestination: SidebarDestination?,
  palette: SidebarPalette,
  onToggleExpanded: () -> Unit,
  onMenuModeChange: (SidebarPagesMenuMode) -> Unit,
  onSelectDestination: (SidebarDestination) -> Unit,
  onVisibilityChange: (SidebarDestination, Boolean) -> Unit,
  onMove: (SidebarDestination, Int) -> Boolean,
  onReset: () -> Unit,
  onDragActiveChange: (Boolean) -> Unit,
) {
  Row(
    modifier = Modifier.fillMaxWidth().heightIn(min = 44.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Row(
      modifier =
        Modifier
          .weight(1f)
          .heightIn(min = 44.dp)
          .clip(RoundedCornerShape(10.dp))
          .clickable(role = Role.Button, onClick = onToggleExpanded)
          .padding(horizontal = 8.dp)
          .semantics {
            stateDescription = if (expanded) nativeString("Expanded") else nativeString("Collapsed")
          },
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
      SidebarDisclosureIcon(expanded, palette)
      Text(
        text = nativeString("Pages"),
        style = ClawTheme.type.caption.copy(fontWeight = FontWeight.Medium),
        color = palette.muted,
        maxLines = 1,
      )
    }

    Box {
      IconButton(
        onClick = { onMenuModeChange(SidebarPagesMenuMode.Navigate) },
        modifier = Modifier.size(48.dp).testTag("sidebar-pages-menu"),
      ) {
        Icon(
          painter = painterResource(R.drawable.ic_web_pen_line),
          contentDescription = nativeString("Edit pinned items"),
          tint = palette.text,
          modifier = Modifier.size(18.dp),
        )
      }

      AppDropdownMenu(
        expanded = menuMode != SidebarPagesMenuMode.Closed,
        onDismissRequest = { onMenuModeChange(SidebarPagesMenuMode.Closed) },
        modifier = Modifier.widthIn(min = 210.dp, max = 340.dp),
        containerColor = palette.elevated,
      ) {
        when (menuMode) {
          SidebarPagesMenuMode.Closed -> {}

          SidebarPagesMenuMode.Navigate -> {
            destinations.forEach { destination ->
              DropdownMenuItem(
                text = { Text(destination.localizedLabel(), maxLines = 1) },
                leadingIcon = {
                  Icon(
                    imageVector = destination.icon,
                    contentDescription = null,
                    tint = palette.text,
                    modifier = Modifier.size(18.dp),
                  )
                },
                trailingIcon = {
                  if (destination == activeDestination) {
                    Icon(
                      painter = painterResource(R.drawable.ic_web_check),
                      contentDescription = nativeString("Selected"),
                      tint = palette.text,
                      modifier = Modifier.size(18.dp),
                    )
                  }
                },
                onClick = {
                  onMenuModeChange(SidebarPagesMenuMode.Closed)
                  onSelectDestination(destination)
                },
              )
            }
            HorizontalDivider(color = palette.hairline)
            DropdownMenuItem(
              text = { Text(nativeString("Edit pinned items"), maxLines = 1) },
              leadingIcon = {
                Icon(
                  painter = painterResource(R.drawable.ic_web_pen_line),
                  contentDescription = null,
                  tint = palette.text,
                  modifier = Modifier.size(18.dp),
                )
              },
              onClick = { onMenuModeChange(SidebarPagesMenuMode.Edit) },
            )
          }

          SidebarPagesMenuMode.Edit -> {
            Text(
              text = nativeString("EDIT PINNED ITEMS"),
              style =
                ClawTheme.type.caption.copy(
                  fontWeight = FontWeight.SemiBold,
                  letterSpacing = 0.8.sp,
                ),
              color = palette.muted,
              modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
            )
            destinations.forEachIndexed { index, destination ->
              key(destination.stableId) {
                val visible = destination.stableId in visiblePageIds
                SidebarNavigationRow(
                  destination = destination,
                  selected = false,
                  pinned = visible,
                  palette = palette,
                  onClick = { onVisibilityChange(destination, !visible) },
                  canMoveUp = index > 0,
                  canMoveDown = index < destinations.lastIndex,
                  onMove = { direction -> onMove(destination, direction) },
                  onDragActiveChange = onDragActiveChange,
                )
              }
            }
            HorizontalDivider(color = palette.hairline)
            DropdownMenuItem(
              text = { Text(nativeString("Reset pinned items"), maxLines = 1) },
              leadingIcon = {
                Icon(
                  painter = painterResource(R.drawable.ic_web_refresh),
                  contentDescription = null,
                  tint = palette.text,
                  modifier = Modifier.size(18.dp),
                )
              },
              onClick = onReset,
            )
          }
        }
      }
    }
  }
}
