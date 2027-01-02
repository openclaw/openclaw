package ai.openclaw.app.ui.chat

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatConnectorCatalog
import ai.openclaw.app.chat.ChatPermissionMode
import ai.openclaw.app.chat.connectorAllowed
import ai.openclaw.app.chat.toolDenied
import ai.openclaw.app.chat.webSearchAllowed
import ai.openclaw.app.chat.withWebSearch
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.operatorScopesAllowAdmin
import ai.openclaw.app.operatorScopesAllowWrite
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawSwitch
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.clawFocusRing
import ai.openclaw.app.ui.foldAwareSheet
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp

@Composable
internal fun ChatAccessSheet(
  viewModel: MainViewModel,
  opening: ChatModelPickerSession,
  admit: () -> Boolean,
  onDismiss: () -> Unit,
  onOpenTools: (() -> Unit)?,
) {
  val chat = remember(opening) { viewModel.chatControllerFor(opening.composerOwner) }
  val sessions by chat.sessions.collectAsState()
  val mainSessionKey by viewModel.mainSessionKey.collectAsState()
  val scopes by viewModel.operatorScopes.collectAsState()
  val connection by viewModel.gatewayConnectionDisplay.collectAsState()
  val settingsAvailable by viewModel.chatPermissionSettingsAvailable.collectAsState()
  val pendingKeys by chat.pendingSessionSettingsKeys.collectAsState()
  val catalog by viewModel.chatConnectors.collectAsState()
  val session = sessions.firstOrNull { isActiveSessionChoice(it.key, opening.sessionKey, mainSessionKey) }
  val settling = session?.permissionModePending == true || opening.sessionKey in pendingKeys
  val canChange = settingsAvailable && !session?.sessionId.isNullOrBlank() && connection.isConnected && operatorScopesAllowWrite(scopes) && !settling
  LaunchedEffect(viewModel, opening) { if (onOpenTools != null) viewModel.refreshChatConnectors(opening.sessionKey) }

  fun canChangeNow(): Boolean {
    val current = chat.sessions.value.firstOrNull { isActiveSessionChoice(it.key, opening.sessionKey, viewModel.mainSessionKey.value) }
    return admit() && viewModel.chatPermissionSettingsAvailable.value && !current?.sessionId.isNullOrBlank() &&
      current.permissionModePending != true && opening.sessionKey !in chat.pendingSessionSettingsKeys.value
  }

  ClawSheet(
    title = nativeString("Chat permissions"),
    onDismissRequest = onDismiss,
    modifier = Modifier.foldAwareSheet(opening.geometry),
  ) {
    ChatAccessContent(
      mode = session?.permissionMode,
      notice =
        when {
          session?.permissionModePending == true -> nativeString("Applying permissions…")
          !settingsAvailable -> nativeString("Update the Gateway to change session permissions.")
          session?.sessionId.isNullOrBlank() -> nativeString("Refresh this chat before changing permissions.")
          else -> null
        },
      waiting = session?.permissionModePending == true,
      enabled = canChange,
      isAdmin = operatorScopesAllowAdmin(scopes),
      webSearchOffered = (catalog as? ChatConnectorCatalog.Ready)?.webSearchOffered != false,
      webSearch = session?.toolOverrides.webSearchAllowed(),
      toolCount =
        (catalog as? ChatConnectorCatalog.Ready)?.takeIf { it.toolsLoaded }?.connectors?.filter { session?.toolOverrides.connectorAllowed(it) }?.sumOf { connector ->
          connector.tools.count { !session?.toolOverrides.toolDenied(connector.name, it.name) }
        },
      onSelect = { mode ->
        if (canChangeNow() && canSelectChatPermissionMode(mode, operatorScopesAllowAdmin(viewModel.operatorScopes.value))) {
          chat.setSessionPermissionMode(opening.sessionKey, mode)
          onDismiss()
        }
      },
      onWebSearchChange = { allowed ->
        if (canChangeNow() && operatorScopesAllowAdmin(viewModel.operatorScopes.value)) {
          chat.updateSessionToolOverrides(opening.sessionKey) { it.withWebSearch(allowed) }
        }
      },
      onOpenTools = onOpenTools?.let { open -> { if (admit()) open() } },
    )
  }
}

@Composable
internal fun ColumnScope.ChatAccessContent(
  mode: ChatPermissionMode?,
  notice: String?,
  waiting: Boolean,
  enabled: Boolean,
  isAdmin: Boolean,
  webSearchOffered: Boolean,
  webSearch: Boolean,
  toolCount: Int?,
  onSelect: (ChatPermissionMode?) -> Unit,
  onWebSearchChange: (Boolean) -> Unit,
  onOpenTools: (() -> Unit)?,
) {
  notice?.let {
    ClawStatusStrip(it, Modifier.padding(horizontal = 8.dp, vertical = 4.dp), icon = if (waiting) null else ImageVector.vectorResource(R.drawable.ic_symbol_info))
  }
  Column(Modifier.selectableGroup()) {
    chatPermissionModes.forEach { option ->
      val allowed = canSelectChatPermissionMode(option, isAdmin)
      val selected = option == mode
      val interactionSource = remember { MutableInteractionSource() }
      val shape = RoundedCornerShape(ClawTheme.radii.card)
      ClawRow(
        title = chatPermissionModeLabel(option),
        modifier =
          Modifier
            .clip(shape)
            .clawFocusRing(interactionSource, shape)
            .selectable(selected, interactionSource, LocalIndication.current, enabled && allowed, Role.RadioButton) { onSelect(option) },
        detail = nativeString("Requires an admin").takeIf { !allowed },
        icon = ImageVector.vectorResource(if (selected) R.drawable.ic_symbol_radio_button_checked else R.drawable.ic_symbol_radio_button_unchecked),
        enabled = enabled && allowed,
        horizontalPadding = 16.dp,
      )
    }
  }
  HorizontalDivider(Modifier.padding(horizontal = 12.dp, vertical = 10.dp), thickness = 1.dp, color = ClawTheme.colors.border)
  val webSearchEnabled = enabled && isAdmin && webSearchOffered
  val webSearchOn = webSearch && webSearchOffered
  val interactionSource = remember { MutableInteractionSource() }
  val shape = RoundedCornerShape(ClawTheme.radii.card)
  ClawRow(
    title = nativeString("Web search"),
    modifier =
      Modifier
        .clip(shape)
        .clawFocusRing(interactionSource, shape)
        .toggleable(webSearchOn, interactionSource, LocalIndication.current, webSearchEnabled, Role.Switch, onWebSearchChange),
    detail =
      when {
        !webSearchOffered -> nativeString("Off for this Gateway")
        !isAdmin -> nativeString("Requires an admin")
        else -> null
      },
    icon = ImageVector.vectorResource(R.drawable.ic_symbol_travel_explore),
    horizontalPadding = 16.dp,
    trailing = { ClawSwitch(webSearchOn, onCheckedChange = null, enabled = webSearchEnabled) },
  )
  onOpenTools?.let { open ->
    ClawRow(
      title = nativeString("Tools"),
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_extension),
      value = toolCount?.toString(),
      horizontalPadding = 16.dp,
      onClick = open,
    )
  }
}

internal val chatPermissionModes = listOf(null, ChatPermissionMode.ReadOnly, ChatPermissionMode.Guarded, ChatPermissionMode.Workspace, ChatPermissionMode.Full)

internal fun chatPermissionModeLabel(mode: ChatPermissionMode?): String =
  when (mode) {
    null -> nativeString("Agent default")
    ChatPermissionMode.ReadOnly -> nativeString("Read only")
    ChatPermissionMode.Guarded -> nativeString("Guarded")
    ChatPermissionMode.Workspace -> nativeString("Workspace")
    ChatPermissionMode.Full -> nativeString("Full access")
  }

internal fun canSelectChatPermissionMode(
  mode: ChatPermissionMode?,
  canSelectFull: Boolean,
): Boolean = mode != ChatPermissionMode.Full || canSelectFull
