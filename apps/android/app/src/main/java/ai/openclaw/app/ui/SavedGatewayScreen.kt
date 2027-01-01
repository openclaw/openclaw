package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.gateway.GatewayProxyCredentials
import ai.openclaw.app.gateway.GatewayProxySaveResult
import ai.openclaw.app.gateway.GatewayRegistryEntry
import ai.openclaw.app.gateway.browserOrigin
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawTextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import kotlinx.coroutines.launch

/** The address without the parts every secure Gateway shares; an unencrypted one keeps its scheme. */
internal fun savedGatewayAddress(entry: GatewayRegistryEntry): String = if (entry.tls) entry.address.removePrefix("wss://").removeSuffix(":443") else entry.address

@Composable
internal fun savedGatewayLoginLabel(
  viewModel: MainViewModel,
  entry: GatewayRegistryEntry,
): String {
  val signedInOrigins by viewModel.signedInBrowserOrigins.collectAsState()
  val origin = entry.browserOrigin()
  return when {
    viewModel.usesBrowserLogin(entry.stableId, origin) -> if (origin in signedInOrigins) nativeString("Browser sign-in") else nativeString("Signed out")
    viewModel.hasGatewayProxyCredentials(entry.stableId) -> nativeString("HTTP Basic")
    else -> nativeString("None")
  }
}

/** The list offers one action at a time; both stay reachable here whatever this phone's access allows. */
@Composable
private fun CurrentConnectionRows(viewModel: MainViewModel) {
  val display by viewModel.gatewayConnectionDisplay.collectAsState()
  val connecting = gatewayIsConnecting(display)
  if (!connecting) {
    SettingsRow(title = nativeString("Reconnect"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_refresh), onClick = viewModel::refreshGatewayConnection)
  }
  if (connecting || display.isConnected) {
    SettingsRow(title = nativeString("Disconnect"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_power_settings_new), onClick = viewModel::disconnect)
  }
}

@Composable
internal fun SavedGatewayScreen(
  viewModel: MainViewModel,
  entry: GatewayRegistryEntry,
  active: Boolean,
  state: String,
  onRename: () -> Unit,
  onProxyLogin: () -> Unit,
  onDetails: () -> Unit,
  onForget: () -> Unit,
  onBack: () -> Unit,
) {
  val enabledStableIds by viewModel.connectedGatewayStableIds.collectAsState()
  SettingsPage(title = entry.displayName, onBack = onBack) {
    SettingsGroup {
      SettingsRow(title = savedGatewayAddress(entry), icon = ImageVector.vectorResource(R.drawable.ic_symbol_dns), detail = state)
      if (active) {
        CurrentConnectionRows(viewModel)
      } else {
        SettingsSwitchRow(
          title = nativeString("Use on this phone"),
          checked = entry.stableId in enabledStableIds,
          onCheckedChange = { viewModel.setGatewayConnectionEnabled(entry.stableId, it) },
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_power_settings_new),
        )
      }
    }
    SettingsGroup(title = nativeString("Saved on this phone")) {
      SettingsRow(title = nativeString("Rename"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_edit), onClick = onRename)
      SettingsRow(
        title = nativeString("Proxy login"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_vpn_key),
        value = savedGatewayLoginLabel(viewModel, entry),
        onClick = onProxyLogin,
      )
      SettingsRow(title = nativeString("Connection details"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_info), onClick = onDetails)
    }
    SettingsGroup {
      SettingsRow(title = nativeString("Forget Gateway"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_delete_outline), onClick = onForget)
    }
  }
}

@Composable
internal fun RenameGatewayScreen(
  viewModel: MainViewModel,
  entry: GatewayRegistryEntry,
  onDone: () -> Unit,
) {
  val scope = rememberCoroutineScope()
  // An untouched automatic name must stay automatic when saved.
  var name by rememberSaveable(entry.stableId) { mutableStateOf(entry.localName.orEmpty()) }
  var saving by remember { mutableStateOf(false) }
  var failed by remember { mutableStateOf(false) }
  SettingsPage(
    title = nativeString("Rename Gateway"),
    onBack = { if (!saving) onDone() },
    footer = {
      ClawTextButton(text = nativeString("Cancel"), onClick = onDone, enabled = !saving)
      ClawSecondaryButton(
        text = nativeString("Save"),
        enabled = !saving,
        onClick = {
          saving = true
          scope.launch {
            if (viewModel.renameGateway(entry.stableId, name)) onDone() else failed = true
            saving = false
          }
        },
      )
    },
  ) {
    SettingsField(
      label = nativeString("Display name"),
      value = name,
      onValueChange = {
        name = it
        failed = false
      },
      placeholder = entry.name,
      error = if (failed) nativeString("Could not save the name. Try again.") else null,
    )
    SettingsNote(nativeString("Only on this phone. Leave blank to restore the default name."))
  }
}

@Composable
internal fun ForgetGatewayScreen(
  viewModel: MainViewModel,
  entry: GatewayRegistryEntry,
  onCancel: () -> Unit,
  onForgotten: () -> Unit,
) {
  SettingsPage(
    title = nativeString("Forget Gateway"),
    onBack = onCancel,
    footer = {
      ClawTextButton(text = nativeString("Cancel"), onClick = onCancel)
      ClawPrimaryButton(
        text = nativeString("Forget"),
        destructive = true,
        onClick = {
          viewModel.forgetGateway(entry.stableId)
          onForgotten()
        },
      )
    },
  ) {
    SettingsPrompt(
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_delete_outline),
      title = nativeString("Forget \$gatewayName?", entry.displayName),
      text = nativeString("This removes \$gatewayName, saved credentials, pinned certificates, cached chats and unsent messages from this phone.", entry.displayName),
    )
  }
}

@Composable
internal fun SavedGatewayLoginScreen(
  viewModel: MainViewModel,
  entry: GatewayRegistryEntry,
  onBack: () -> Unit,
) {
  val scope = rememberCoroutineScope()
  val signedInOrigins by viewModel.signedInBrowserOrigins.collectAsState()
  var editing by remember { mutableStateOf(false) }
  var saving by remember { mutableStateOf(false) }
  var failure by remember { mutableStateOf<GatewayProxySaveResult?>(null) }
  val endpoint =
    GatewayEndpoint(
      stableId = entry.stableId,
      name = entry.displayName,
      host = entry.host.orEmpty(),
      port = entry.port ?: 443,
      tlsEnabled = entry.tls,
      contextPath = entry.contextPath,
    )
  val origin = entry.browserOrigin()
  val browserConfigured = viewModel.usesBrowserLogin(entry.stableId, origin)
  val principal = viewModel.gatewayProxyPrincipal(entry.stableId)

  fun save(credentials: GatewayProxyCredentials?) {
    saving = true
    failure = null
    scope.launch {
      val result = viewModel.saveGatewayProxyCredentials(endpoint, credentials)
      saving = false
      if (result == GatewayProxySaveResult.SAVED) editing = false else failure = result
    }
  }

  if (editing) {
    ConnectDialog(onDismissRequest = { if (!saving) editing = false }, title = nativeString("Proxy sign-in")) {
      GatewayProxyLoginScreen(
        endpoint = endpoint,
        username = principal?.username.orEmpty(),
        configured = viewModel.hasGatewayProxyCredentials(entry.stableId),
        onCancel = { editing = false },
        onSave = ::save,
        onRemove = { save(null) }.takeIf { viewModel.hasGatewayProxyCredentials(entry.stableId) || browserConfigured },
        leavingBrowser = browserConfigured,
        saveLabel = nativeString("Save"),
        saving = saving,
        error =
          when (failure) {
            GatewayProxySaveResult.ACCOUNT_LOCKED -> gatewayProxyAccountLockedMessage()
            GatewayProxySaveResult.FAILED -> nativeString("Could not save proxy login. Try again.")
            GatewayProxySaveResult.SAVED, null -> null
          },
        usernameLocked = principal?.locked == true,
      )
    }
  }

  SettingsPage(title = nativeString("Proxy login"), onBack = onBack) {
    SettingsGroup {
      SettingsRow(title = entry.displayName, icon = ImageVector.vectorResource(R.drawable.ic_symbol_lock), detail = savedGatewayAddress(entry))
      SettingsRow(
        title = nativeString("Proxy authentication"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_vpn_key),
        value = savedGatewayLoginLabel(viewModel, entry),
        onClick = {
          failure = null
          editing = true
        },
      )
    }
    if (entry.tls && principal == null && entry.host != null && entry.port != null) {
      BrowserSignInButton(viewModel, endpoint, signedIn = browserConfigured && origin in signedInOrigins) { viewModel.signInToGateway(endpoint, it) }
    }
  }
}
