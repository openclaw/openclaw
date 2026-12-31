package ai.openclaw.app.ui

import ai.openclaw.app.GatewayConnectionDisplay
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.gateway.GatewayRegistryEntry
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.manualGatewayEndpoint
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawSegmentedControl
import ai.openclaw.app.ui.design.ClawSpinner
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTextField
import ai.openclaw.app.ui.design.ClawTheme
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp

private enum class GatewayPage {
  Saved,
  Rename,
  Login,
  Details,
  Forget,
  Access,
  Pairing,
  SetupCode,
  Manual,
  Nearby,
}

@Composable
internal fun GatewaySettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
  openAccess: Boolean = false,
) {
  val savedGateways by viewModel.pairedGateways.collectAsState()
  val discoveredGateways by viewModel.gateways.collectAsState()
  val gateways = remember(savedGateways, discoveredGateways) { savedGateways.map { viewModel.gatewaySettingsEntry(it, discoveredGateways) } }
  val display by viewModel.gatewayConnectionDisplay.collectAsState()
  val adminAvailable by viewModel.operatorAdminScopeAvailable.collectAsState()
  val activeStableId by viewModel.activeGatewayStableId.collectAsState()
  val enabledStableIds by viewModel.connectedGatewayStableIds.collectAsState()
  // While a switch is connecting, the live status already belongs to its target.
  val currentStableId = display.targetStableId?.takeIf { target -> gateways.any { it.stableId == target } } ?: activeStableId
  var pages by rememberSaveable { mutableStateOf(if (openAccess) listOf(GatewayPage.Access) else emptyList()) }
  var selectedStableId by rememberSaveable { mutableStateOf<String?>(null) }
  // Pages stay on the Gateway they were opened for, even if the list or the connection changes.
  val selected = gateways.firstOrNull { it.stableId == (selectedStableId ?: currentStableId) }

  fun open(
    page: GatewayPage,
    stableId: String? = selectedStableId,
  ) {
    selectedStableId = stableId
    pages = pages + page
  }

  fun back() {
    if (openAccess && pages == listOf(GatewayPage.Access)) onBack() else pages = pages.dropLast(1)
  }

  fun state(entry: GatewayRegistryEntry): String =
    when {
      entry.stableId == currentStableId -> currentGatewayState(display, adminAvailable)
      entry.stableId in enabledStableIds -> nativeString("Enabled")
      else -> nativeString("Disabled")
    }

  LaunchedEffect(viewModel) { viewModel.loadGatewaySettings() }
  // Access and pairing describe the live connection, so they close when another Gateway takes over.
  LaunchedEffect(currentStableId) {
    val live = pages.any { it == GatewayPage.Access || it == GatewayPage.Pairing }
    if (live && selectedStableId != null && selectedStableId != currentStableId) pages = emptyList()
  }
  BackHandler(enabled = pages.isNotEmpty()) { back() }

  val page = pages.lastOrNull()
  when (page) {
    GatewayPage.Pairing -> return NodesDevicesSettingsScreen(viewModel = viewModel, onBack = ::back)
    GatewayPage.SetupCode -> return GatewaySetupCodeScreen(viewModel, gateways, onBack = ::back)
    GatewayPage.Manual -> return GatewayManualScreen(viewModel, gateways, onBack = ::back)
    GatewayPage.Nearby -> return NearbyGatewaysScreen(viewModel, gateways, onBack = ::back)
    else -> Unit
  }
  if (page != null && selected != null) {
    val current = selected.stableId == currentStableId
    when (page) {
      GatewayPage.Rename -> {
        RenameGatewayScreen(viewModel, selected, onDone = ::back)
      }

      GatewayPage.Login -> {
        SavedGatewayLoginScreen(viewModel, selected, onBack = ::back)
      }

      GatewayPage.Details -> {
        GatewayDetailsScreen(viewModel, selected, current, state(selected), onBack = ::back)
      }

      GatewayPage.Forget -> {
        ForgetGatewayScreen(viewModel, selected, onCancel = ::back, onForgotten = { pages = emptyList() })
      }

      GatewayPage.Access -> {
        GatewayAccessScreen(
          viewModel = viewModel,
          gatewayName = selected.displayName,
          onReviewPairing = { open(GatewayPage.Pairing) },
          onEnterSetupCode = { open(GatewayPage.SetupCode, null) },
          onDiagnostics = { open(GatewayPage.Details) },
          onOpenGateway = { pages = emptyList() },
          onBack = ::back,
        )
      }

      else -> {
        SavedGatewayScreen(
          viewModel = viewModel,
          entry = selected,
          active = current,
          state = state(selected),
          onRename = { open(GatewayPage.Rename) },
          onProxyLogin = { open(GatewayPage.Login) },
          onDetails = { open(GatewayPage.Details) },
          onForget = { open(GatewayPage.Forget) },
          onBack = ::back,
        )
      }
    }
    return
  }

  val repeatedNames =
    gateways
      .groupingBy { it.displayName }
      .eachCount()
      .filterValues { it > 1 }
      .keys
  SettingsPage(title = nativeString("Gateway"), onBack = onBack) {
    if (gateways.isNotEmpty()) {
      SettingsGroup(title = nativeString("Saved Gateways")) {
        gateways.sortedByDescending { it.stableId == currentStableId }.forEach { entry ->
          if (entry.stableId == currentStableId) {
            CurrentGatewayRow(viewModel, entry, display, state(entry), limited = !adminAvailable) { open(GatewayPage.Saved, entry.stableId) }
            if (display.isConnected && !adminAvailable) {
              SettingsRow(title = nativeString("Review access"), onClick = { open(GatewayPage.Access, entry.stableId) })
            }
          } else {
            SettingsActionRow(
              title = entry.displayName,
              detail = savedGatewayLoginLabel(viewModel, entry).takeUnless { it == nativeString("None") || entry.displayName in repeatedNames } ?: savedGatewayAddress(entry),
              onClick = { open(GatewayPage.Saved, entry.stableId) },
              action = { ClawTextButton(text = nativeString("Connect"), onClick = { viewModel.switchToGateway(entry.stableId) }) },
            )
          }
        }
      }
      GatewayNetworkHelp(display)
    }
    SettingsGroup(title = nativeString("Add Gateway")) {
      SettingsRow(title = nativeString("Scan QR code"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_qr_code_scanner), onClick = { viewModel.openGatewayAddition(SetupMethodPage.Scan) })
      SettingsRow(title = nativeString("Choose an image"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_photo_library), onClick = { viewModel.openGatewayAddition(SetupMethodPage.Image) })
      SettingsRow(title = nativeString("Enter setup code"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_keyboard), onClick = { open(GatewayPage.SetupCode, null) })
      SettingsRow(title = nativeString("Set up manually"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_tune), onClick = { open(GatewayPage.Manual, null) })
      SettingsRow(title = nativeString("Nearby Gateways"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_wifi), onClick = { open(GatewayPage.Nearby, null) })
    }
  }
}

@Composable
private fun CurrentGatewayRow(
  viewModel: MainViewModel,
  entry: GatewayRegistryEntry,
  display: GatewayConnectionDisplay,
  state: String,
  limited: Boolean,
  onOpen: () -> Unit,
) {
  val connecting = gatewayIsConnecting(display)
  SettingsActionRow(
    title = entry.displayName,
    detail = nativeString("Current · \$state", state),
    onClick = onOpen,
    trailing = {
      if (connecting) {
        ClawSpinner(contentDescription = nativeString("Connecting"))
      } else {
        Icon(ImageVector.vectorResource(R.drawable.ic_symbol_settings), contentDescription = null, modifier = Modifier.size(ClawTheme.spacing.rowIcon), tint = ClawTheme.colors.textMuted)
      }
    },
    action =
      when {
        connecting -> null
        display.isConnected && !limited -> ({ ClawTextButton(text = nativeString("Disconnect"), onClick = viewModel::disconnect) })
        else -> ({ ClawSecondaryButton(text = nativeString("Reconnect"), onClick = viewModel::refreshGatewayConnection) })
      },
  )
}

@Composable
private fun GatewayNetworkHelp(display: GatewayConnectionDisplay) {
  val problem = display.problem?.takeIf { it.isNetworkFailure } ?: return
  val uriHandler = LocalUriHandler.current
  SettingsNote(recoveryGatewayAuthDetail(problem))
  gatewayNetworkRecoveryHelpUrl(problem)?.let { url ->
    ClawTextButton(text = nativeString("Set up Tailscale"), onClick = { uriHandler.openUri(url) })
  }
}

/** Confirms credential replacement, then the destination and its proxy login, before anything connects. */
@Composable
private fun rememberGatewayConnect(
  viewModel: MainViewModel,
  onConnecting: () -> Unit,
): (GatewayConnectPlan) -> Unit {
  var review by remember { mutableStateOf<GatewayConnectPlan?>(null) }
  var replacement by remember { mutableStateOf<GatewayConnectPlan?>(null) }
  review?.let { plan ->
    GatewayProxyConnectionReview(
      viewModel = viewModel,
      plan = plan,
      onCancel = { review = null },
      onConnect = { confirmed, browser ->
        review = null
        viewModel.saveGatewayConfigAndConnect(confirmed, launchBrowser = browser)
        onConnecting()
      },
    )
  }
  replacement?.let { plan ->
    FoldAwarePrompt(
      onDismissRequest = { replacement = null },
      title = nativeString("Replace gateway setup?"),
      text = { Text(gatewaySettingsSetupResetConfirmationText(), style = ClawTheme.type.body, color = ClawTheme.colors.text) },
      actions = {
        ClawTextButton(text = nativeString("Cancel"), onClick = { replacement = null })
        ClawTextButton(
          text = nativeString("Replace setup"),
          onClick = {
            replacement = null
            review = plan
          },
        )
      },
      containerColor = ClawTheme.colors.surface,
    )
  }
  return { plan -> if (plan.savedAuthAction == GatewaySavedAuthAction.REPLACE_SETUP) replacement = plan else review = plan }
}

/** Unlike adding, entering a code here can replace the credentials of a Gateway that is already saved. */
@Composable
private fun GatewaySetupCodeScreen(
  viewModel: MainViewModel,
  gateways: List<GatewayRegistryEntry>,
  onBack: () -> Unit,
) {
  val savedAddress = rememberCurrentGatewayAddress(viewModel, gateways)
  val manualPort by viewModel.manualPort.collectAsState()
  val manualTls by viewModel.manualTls.collectAsState()
  var setupCode by remember { mutableStateOf("") }
  var error by remember { mutableStateOf<String?>(null) }
  var showHelp by rememberSaveable { mutableStateOf(false) }
  val connect = rememberGatewayConnect(viewModel, onConnecting = onBack)
  SettingsPage(
    title = nativeString("Setup code"),
    onBack = onBack,
    footer = {
      ClawPrimaryButton(
        text = nativeString("Connect"),
        onClick = {
          val plan =
            resolveGatewayConnectPlan(
              useSetupCode = true,
              setupCode = setupCode,
              savedManualHost = savedAddress,
              savedManualPort = manualPort.toString(),
              savedManualTls = manualTls,
              manualHostInput = "",
              manualPortInput = "",
              manualTlsInput = manualTls,
              tokenInput = "",
              bootstrapTokenInput = "",
              passwordInput = "",
            )
          if (plan == null) error = nativeString("Enter a valid setup code or gateway address.") else connect(plan)
        },
      )
    },
  ) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
      ClawTextField(
        value = setupCode,
        onValueChange = {
          setupCode = it
          error = null
        },
        placeholder = "",
        label = nativeString("Setup code"),
        secret = true,
      )
      error?.let { Text(it, style = ClawTheme.type.caption, color = ClawTheme.colors.warning) }
    }
    ClawRow(
      title = nativeString("Where to find the code"),
      emphasized = true,
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_help_outline),
      onClick = { showHelp = !showHelp },
    )
    if (showHelp) SettingsNote(nativeString("Run openclaw qr on the computer running your Gateway, then paste its setup code here or scan the QR code."))
  }
}

@Composable
private fun GatewayManualScreen(
  viewModel: MainViewModel,
  gateways: List<GatewayRegistryEntry>,
  onBack: () -> Unit,
) {
  val savedAddress = rememberCurrentGatewayAddress(viewModel, gateways)
  val manualPort by viewModel.manualPort.collectAsState()
  val manualTls by viewModel.manualTls.collectAsState()
  var address by remember(savedAddress) { mutableStateOf(savedAddress) }
  var tls by remember(manualTls) { mutableStateOf(manualTls) }
  var token by remember { mutableStateOf("") }
  var bootstrapToken by remember { mutableStateOf("") }
  var password by remember { mutableStateOf("") }
  var error by remember { mutableStateOf<String?>(null) }
  val transport = remember(address, tls) { gatewayManualTransportPresentation(hostInput = address, requestedTls = tls) }
  val connect = rememberGatewayConnect(viewModel, onConnecting = onBack)
  SettingsPage(
    title = nativeString("Manual Gateway"),
    onBack = onBack,
    footer = {
      ClawSecondaryButton(
        text = nativeString("Save & connect"),
        onClick = {
          val plan =
            resolveGatewayConnectPlan(
              useSetupCode = false,
              setupCode = "",
              savedManualHost = savedAddress,
              savedManualPort = manualPort.toString(),
              savedManualTls = manualTls,
              manualHostInput = address,
              manualPortInput = manualPort.toString(),
              manualTlsInput = transport.effectiveTls,
              tokenInput = token,
              bootstrapTokenInput = bootstrapToken,
              passwordInput = password,
            )
          if (plan == null) error = nativeString("Enter a valid setup code or gateway address.") else connect(plan)
        },
      )
    },
  ) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
      ClawTextField(
        value = address,
        onValueChange = {
          address = it
          error = null
        },
        placeholder = "",
        label = nativeString("Gateway URL"),
        modifier = Modifier.fillMaxWidth(),
      )
      if (!address.contains("://")) {
        Text(nativeString("Connection security"), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
        ClawSegmentedControl(
          options = listOf(false, true),
          selected = transport.effectiveTls,
          onSelect = { tls = it },
          enabledOptions = if (transport.requiresTls) setOf(true) else setOf(false, true),
          optionLabel = { if (it) nativeString("Secure (TLS)") else nativeString("Unencrypted") },
        )
        transport.helperText?.let { Text(it, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted) }
      }
      Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        GatewaySecretField(token, nativeString("Token"), Modifier.weight(1f)) {
          token = it
          error = null
        }
        GatewaySecretField(bootstrapToken, nativeString("Bootstrap"), Modifier.weight(1.05f)) {
          bootstrapToken = it
          error = null
        }
      }
      GatewaySecretField(password, nativeString("Password"), Modifier.fillMaxWidth()) {
        password = it
        error = null
      }
      error?.let { Text(it, style = ClawTheme.type.caption, color = ClawTheme.colors.warning) }
    }
  }
}

@Composable
private fun GatewaySecretField(
  value: String,
  label: String,
  modifier: Modifier,
  onValueChange: (String) -> Unit,
) {
  ClawTextField(value = value, onValueChange = onValueChange, placeholder = "", label = label, modifier = modifier, secret = true)
}

@Composable
private fun NearbyGatewaysScreen(
  viewModel: MainViewModel,
  gateways: List<GatewayRegistryEntry>,
  onBack: () -> Unit,
) {
  val discoveredGateways by viewModel.gateways.collectAsState()
  DisposableEffect(viewModel) {
    val discovery = viewModel.startGatewayDiscovery()
    onDispose { discovery.cancel() }
  }
  SettingsPage(title = nativeString("Nearby Gateways"), onBack = onBack) {
    if (discoveredGateways.isEmpty()) {
      SettingsCopy(nativeString("No gateways found yet. Use manual setup if discovery is blocked."))
    } else {
      SettingsGroup {
        discoveredGateways.forEach { endpoint ->
          SettingsRow(
            title = gateways.firstOrNull { it.stableId == endpoint.stableId }?.displayName ?: endpoint.name,
            icon = ImageVector.vectorResource(R.drawable.ic_symbol_dns),
            detail = "${endpoint.host}:${endpoint.port}",
            onClick = {
              viewModel.connect(endpoint)
              onBack()
            },
            trailing = { Text(nativeString("Connect"), style = ClawTheme.type.label.copy(fontWeight = FontWeight.Bold), color = ClawTheme.colors.text) },
          )
        }
      }
    }
  }
}

@Composable
private fun rememberCurrentGatewayAddress(
  viewModel: MainViewModel,
  gateways: List<GatewayRegistryEntry>,
): String {
  val activeStableId by viewModel.activeGatewayStableId.collectAsState()
  val manualHost by viewModel.manualHost.collectAsState()
  val manualPort by viewModel.manualPort.collectAsState()
  val manualTls by viewModel.manualTls.collectAsState()
  return gateways
    .firstOrNull { it.stableId == activeStableId }
    ?.let(::manualGatewayEndpoint)
    ?.let { gatewayManualAddressForEditing(it.host, it.port.toString(), it.tlsEnabled) + it.contextPath }
    ?: gatewayManualAddressForEditing(manualHost.ifBlank { "127.0.0.1" }, manualPort.toString(), manualTls)
}

internal fun gatewaySettingsSetupResetConfirmationText(): String =
  nativeString(
    "Replacing the setup code clears this phone's saved setup credentials and device tokens before reconnecting. This phone may need node capability approval again; continue only when you mean to pair with a fresh gateway setup code.",
  )
