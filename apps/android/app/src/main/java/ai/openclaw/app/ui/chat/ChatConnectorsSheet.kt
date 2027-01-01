package ai.openclaw.app.ui.chat

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatConnector
import ai.openclaw.app.chat.ChatConnectorCatalog
import ai.openclaw.app.chat.ChatConnectorTool
import ai.openclaw.app.chat.connectorAllowed
import ai.openclaw.app.chat.toolDenied
import ai.openclaw.app.chat.withConnector
import ai.openclaw.app.chat.withTool
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSectionLabel
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawSwitch
import ai.openclaw.app.ui.design.ClawTheme
import androidx.activity.compose.BackHandler
import androidx.annotation.DrawableRes
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import kotlinx.serialization.json.JsonObject

/** The same list from Add and from Chat permissions. Choices apply to this conversation only. */
@Composable
internal fun ChatConnectorsSheet(
  viewModel: MainViewModel,
  sessionKey: String,
  canChange: Boolean,
  onBack: () -> Unit,
  onDismiss: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val catalog by viewModel.chatConnectors.collectAsState()
  val sessions by viewModel.chatSessions.collectAsState()
  val pending by viewModel.chatPendingSessionSettingsKeys.collectAsState()
  val session = sessions.firstOrNull { it.key == sessionKey }
  val overrides = session?.toolOverrides
  val enabled = canChange && !session?.sessionId.isNullOrBlank() && sessionKey !in pending
  var open by remember { mutableStateOf<String?>(null) }
  val connector = (catalog as? ChatConnectorCatalog.Ready)?.connectors?.firstOrNull { it.name == open }
  LaunchedEffect(viewModel, sessionKey) { viewModel.refreshChatConnectors(sessionKey) }

  fun change(update: (JsonObject?) -> JsonObject?) = viewModel.setChatToolOverrides(sessionKey, update)
  ClawSheet(
    title = connector?.title ?: nativeString("Connectors"),
    onDismissRequest = onDismiss,
    modifier = modifier,
    onBack = { if (connector != null) open = null else onBack() },
  ) {
    BackHandler { if (connector != null) open = null else onBack() }
    if (connector != null) {
      ConnectorTools(connector, overrides, enabled, (catalog as ChatConnectorCatalog.Ready).toolsLoaded, onRetry = { viewModel.refreshChatConnectors(sessionKey) }, onChange = { change(it) })
    } else {
      ConnectorList(catalog, overrides, enabled, onRetry = { viewModel.refreshChatConnectors(sessionKey) }, onOpen = { open = it }, onChange = { change(it) })
    }
    if (!canChange && catalog is ChatConnectorCatalog.Ready) {
      Text(
        nativeString("Only an admin can change which tools a chat may use."),
        Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
        style = ClawTheme.type.caption,
        color = ClawTheme.colors.textMuted,
      )
    }
  }
}

@Composable
private fun ConnectorList(
  catalog: ChatConnectorCatalog,
  overrides: JsonObject?,
  enabled: Boolean,
  onRetry: () -> Unit,
  onOpen: (String) -> Unit,
  onChange: ((JsonObject?) -> JsonObject?) -> Unit,
) {
  when (catalog) {
    ChatConnectorCatalog.Loading -> {
      ClawStatusStrip(nativeString("Checking connectors"), Modifier.padding(horizontal = 8.dp, vertical = 4.dp))
    }

    ChatConnectorCatalog.Failed -> {
      ConnectorsUnavailable(onRetry, Modifier.padding(horizontal = 8.dp, vertical = 4.dp))
    }

    ChatConnectorCatalog.NoAccess -> {
      ClawEmptyState(nativeString("You don’t have access to connectors"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_lock))
    }

    is ChatConnectorCatalog.Ready -> {
      if (catalog.connectors.isEmpty()) ClawEmptyState(nativeString("No connectors"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_extension))
      for (connector in catalog.connectors) {
        val allowed = overrides.connectorAllowed(connector)
        val detail = nativeString("Sign in required").takeIf { connector.needsSignIn && allowed }
        if (connector.tools.isEmpty()) {
          SwitchRow(connector.symbol, connector.title, allowed, enabled, detail) { next -> onChange { it.withConnector(connector, next) } }
        } else {
          val usable = connector.tools.count { !overrides.toolDenied(connector.name, it.name) }
          ClawRow(
            connector.title,
            detail =
              when {
                !allowed -> nativeString("Off")
                detail != null -> detail
                usable == 1 -> nativeString("1 tool")
                else -> nativeString("\$count tools", usable)
              },
            icon = ImageVector.vectorResource(connector.symbol),
            horizontalPadding = 16.dp,
            onClick = { onOpen(connector.name) },
          )
        }
      }
    }
  }
}

@Composable
private fun ConnectorTools(
  connector: ChatConnector,
  overrides: JsonObject?,
  enabled: Boolean,
  toolsLoaded: Boolean,
  onRetry: () -> Unit,
  onChange: ((JsonObject?) -> JsonObject?) -> Unit,
) {
  val allowed = overrides.connectorAllowed(connector)
  SwitchRow(connector.symbol, nativeString("Allow in this chat"), allowed, enabled) { next -> onChange { it.withConnector(connector, next) } }
  ClawSectionLabel(nativeString("Tools"), Modifier.padding(start = 12.dp, top = 20.dp, end = 12.dp, bottom = 6.dp))
  if (!toolsLoaded) ConnectorsUnavailable(onRetry, Modifier.padding(horizontal = 8.dp, vertical = 4.dp))
  for (tool in connector.tools) {
    SwitchRow(tool.symbol, tool.label, !overrides.toolDenied(connector.name, tool.name), enabled && allowed) { next -> onChange { it.withTool(connector.name, tool.name, next) } }
  }
}

/** Only this list failed: files, sending and tools that already work stay available. */
@Composable
internal fun ConnectorsUnavailable(
  onRetry: () -> Unit,
  modifier: Modifier = Modifier,
) {
  ClawStatusStrip(
    nativeString("Connectors unavailable"),
    modifier.border(1.dp, ClawTheme.colors.hairline, RoundedCornerShape(ClawTheme.radii.card)),
    icon = ImageVector.vectorResource(R.drawable.ic_symbol_extension),
    actionLabel = nativeString("Retry"),
    onAction = onRetry,
  )
}

@Composable
private fun SwitchRow(
  @DrawableRes icon: Int,
  title: String,
  checked: Boolean,
  enabled: Boolean,
  detail: String? = null,
  onChange: (Boolean) -> Unit,
) {
  ClawRow(
    title,
    modifier = Modifier.clip(RoundedCornerShape(ClawTheme.radii.card)).toggleable(checked, enabled = enabled, role = Role.Switch, onValueChange = onChange),
    detail = detail,
    icon = ImageVector.vectorResource(icon),
    horizontalPadding = 16.dp,
    trailing = { ClawSwitch(checked, onCheckedChange = null, enabled = enabled) },
  )
}

internal val ChatConnector.symbol: Int
  @DrawableRes get() =
    when {
      "github" in name.lowercase() || "gitlab" in name.lowercase() -> R.drawable.ic_symbol_code
      "calendar" in name.lowercase() -> R.drawable.ic_symbol_today
      "drive" in name.lowercase() || "file" in name.lowercase() -> R.drawable.ic_symbol_folder
      else -> R.drawable.ic_symbol_extension
    }

private val ChatConnectorTool.symbol: Int
  @DrawableRes get() =
    when {
      "search" in name.lowercase() -> R.drawable.ic_symbol_search
      "list" in name.lowercase() || "read" in name.lowercase() || "get" in name.lowercase() -> R.drawable.ic_symbol_list
      else -> R.drawable.ic_symbol_construction
    }
