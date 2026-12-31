package ai.openclaw.app.ui

import ai.openclaw.app.GatewayConnectionDisplay
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.gateway.GatewayRegistryEntry
import ai.openclaw.app.gateway.formatGatewayAuthority
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeText
import ai.openclaw.app.manualGatewayEndpoint
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawSpinner
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.text.input.KeyboardType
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
  Switch,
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

  val currentGateway = gateways.firstOrNull { it.stableId == currentStableId }
  val currentName = currentGateway?.displayName
  val page = pages.lastOrNull()
  when (page) {
    GatewayPage.Pairing -> {
      return NodesDevicesSettingsScreen(viewModel = viewModel, onBack = { back() })
    }

    GatewayPage.SetupCode -> {
      return GatewaySetupCodeScreen(
        viewModel,
        gateways,
        currentGateway,
        onOpenSaved = {
          selectedStableId = it
          pages = listOf(GatewayPage.Saved)
        },
        onConnecting = { pages = emptyList() },
        onBack = { back() },
      )
    }

    GatewayPage.Manual -> {
      return GatewayManualScreen(viewModel, currentGateway, onUseSetupCode = { pages = listOf(GatewayPage.SetupCode) }, onConnecting = { pages = emptyList() }, onBack = { back() })
    }

    GatewayPage.Nearby -> {
      return NearbyGatewaysScreen(viewModel, gateways, currentName, onManual = { open(GatewayPage.Manual, null) }, onBack = { back() }, onConnecting = { pages = emptyList() })
    }

    else -> {}
  }
  if (page != null && selected != null) {
    val current = selected.stableId == currentStableId
    when (page) {
      GatewayPage.Rename -> {
        RenameGatewayScreen(viewModel, selected, onDone = { back() })
      }

      GatewayPage.Login -> {
        SavedGatewayLoginScreen(viewModel, selected, onBack = { back() })
      }

      GatewayPage.Details -> {
        GatewayDetailsScreen(viewModel, selected, current, state(selected), onBack = { back() })
      }

      GatewayPage.Forget -> {
        ForgetGatewayScreen(viewModel, selected, onCancel = { back() }, onForgotten = { pages = emptyList() })
      }

      GatewayPage.Switch -> {
        GatewaySwitchReviewScreen(
          gatewayName = selected.displayName,
          address = savedGatewayAddress(selected),
          currentName = currentName,
          onCancel = { back() },
          onConnect = { address -> viewModel.switchToReviewedGateway(selected.stableId, address).also { if (it) pages = emptyList() } },
        )
      }

      GatewayPage.Access -> {
        GatewayAccessScreen(
          viewModel = viewModel,
          gatewayName = selected.displayName,
          onReviewPairing = { open(GatewayPage.Pairing) },
          onEnterSetupCode = { open(GatewayPage.SetupCode, null) },
          onDiagnostics = { open(GatewayPage.Details) },
          onOpenGateway = { pages = emptyList() },
          onBack = { back() },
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
          onBack = { back() },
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
              action = { ClawTextButton(text = nativeString("Connect"), onClick = { if (entry.host == null) viewModel.switchToGateway(entry.stableId) else open(GatewayPage.Switch, entry.stableId) }) },
            )
          }
        }
      }
      GatewayNetworkHelp(display)
    }
    SettingsGroup(title = nativeString("Add Gateway")) {
      SettingsRow(title = nativeString("Scan QR code"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_qr_code_scanner), onClick = { viewModel.openGatewayAddition(SetupMethodPage.Scan) })
      SettingsRow(title = nativeString("Choose an image"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_photo_library), onClick = { viewModel.openGatewayAddition(SetupMethodPage.Image) })
      SettingsRow(title = nativeString("Enter setup code"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_keyboard), onClick = { if (gateways.isEmpty()) viewModel.openGatewayAddition(SetupMethodPage.Code) else open(GatewayPage.SetupCode, null) })
      SettingsRow(title = nativeString("Set up manually"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_tune), onClick = { if (gateways.isEmpty()) viewModel.openGatewayAddition(manual = true) else open(GatewayPage.Manual, null) })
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

/** Shows the destination, its proxy login and what it replaces before anything is saved or connected. */
@Composable
private fun rememberGatewayConnect(
  viewModel: MainViewModel,
  current: GatewayRegistryEntry?,
  onConnecting: () -> Unit,
): (GatewayConnectPlan) -> Unit {
  var review by remember { mutableStateOf<GatewayConnectPlan?>(null) }
  review?.let { plan ->
    GatewayProxyConnectionReview(
      viewModel = viewModel,
      plan = plan,
      onCancel = { review = null },
      note =
        current
          ?.takeIf { it.stableId != plan.config.endpoint.stableId }
          ?.let { nativeString("This will replace \$currentName as the active connection on this phone.", it.displayName) },
    ) { confirmed, browser ->
      review = null
      viewModel.saveGatewayConfigAndConnect(confirmed, launchBrowser = browser)
      onConnecting()
    }
  }
  return { review = it }
}

@Composable
private fun GatewaySetupCodeScreen(
  viewModel: MainViewModel,
  gateways: List<GatewayRegistryEntry>,
  current: GatewayRegistryEntry?,
  onOpenSaved: (String) -> Unit,
  onConnecting: () -> Unit,
  onBack: () -> Unit,
) {
  val context = LocalContext.current
  var code by remember { mutableStateOf("") }
  var rejection by remember { mutableStateOf<SetupCodeRejection?>(null) }
  var showGuide by rememberSaveable { mutableStateOf(false) }
  var confirmReplacement by remember { mutableStateOf(false) }
  val connect = rememberGatewayConnect(viewModel, current, onConnecting)
  val config = remember(code) { resolveScannedSetupCodeResult(code).setupCode?.let { resolveGatewayConnectConfig(true, it, "", "", false, "", "", "") } }
  val saved = config?.let { target -> gateways.firstOrNull { it.stableId == target.endpoint.stableId } }

  fun edit(value: String) {
    code = value
    rejection = null
  }

  fun submit() {
    if (config == null) {
      rejection = setupCodeRejection(resolveScannedSetupCodeResult(code).error, SetupCodeSource.Entry)
    } else {
      connect(GatewayConnectPlan(config, GatewaySavedAuthAction.REPLACE_SETUP))
    }
  }

  if (showGuide) {
    BackHandler { showGuide = false }
    SetupGuideScreen(onBack = { showGuide = false }, onScan = { viewModel.openGatewayAddition(SetupMethodPage.Scan) })
    return
  }
  if (confirmReplacement && saved != null) {
    FoldAwarePrompt(
      onDismissRequest = { confirmReplacement = false },
      title = nativeString("Replace gateway setup?"),
      text = { Text(gatewaySettingsSetupResetConfirmationText(), style = ClawTheme.type.body, color = ClawTheme.colors.text) },
      actions = {
        ClawTextButton(text = nativeString("Cancel"), onClick = { confirmReplacement = false })
        ClawTextButton(
          text = nativeString("Replace setup"),
          onClick = {
            confirmReplacement = false
            submit()
          },
        )
      },
    )
  }
  val fill = Modifier.fillMaxWidth()
  SettingsPage(
    title = nativeString("Setup code"),
    onBack = onBack,
    footer = {
      when {
        saved != null -> ClawPrimaryButton(text = nativeString("Open \$gatewayName", saved.displayName), onClick = { onOpenSaved(saved.stableId) }, modifier = fill)
        code.isBlank() -> ClawSecondaryButton(text = nativeString("Continue"), onClick = {}, modifier = fill, enabled = false)
        else -> ClawPrimaryButton(text = nativeString("Continue"), onClick = { submit() }, modifier = fill)
      }
    },
  ) {
    ConnectField(label = nativeString("Setup code"), value = code, onValueChange = ::edit, secret = true, filled = true, modifier = Modifier.testTag("setup-code"))
    Row {
      if (code.isEmpty()) {
        ClawTextButton(text = nativeString("Paste"), onClick = { context.clipboardText()?.let(::edit) }, icon = ImageVector.vectorResource(R.drawable.ic_symbol_content_paste))
      } else {
        ClawTextButton(text = nativeString("Clear"), onClick = { edit("") }, icon = ImageVector.vectorResource(R.drawable.ic_symbol_close))
      }
    }
    when {
      saved != null -> {
        ClawStatusStrip(
          text = nativeString("This Gateway is already saved."),
          modifier = SettingsMargin(top = 4.dp, bottom = 4.dp).then(Modifier.padding(horizontal = 8.dp)),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_info),
        )
        // The only way to give a saved Gateway new access without forgetting its chats.
        ClawRow(nativeString("Replace setup"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_key), emphasized = true, onClick = { confirmReplacement = true })
      }

      rejection != null -> {
        ConnectError((rejection?.text ?: setupCodeNotAccepted).resolveNativeText())
      }

      else -> {
        SettingsCopy(nativeString("Use the text below the QR code on your computer."))
      }
    }
    ClawRow(nativeString("Where to find the code"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_help_outline), emphasized = true, onClick = { showGuide = true })
  }
}

@Composable
private fun GatewayManualScreen(
  viewModel: MainViewModel,
  current: GatewayRegistryEntry?,
  onUseSetupCode: () -> Unit,
  onConnecting: () -> Unit,
  onBack: () -> Unit,
) {
  val savedHost by viewModel.manualHost.collectAsState()
  val savedPort by viewModel.manualPort.collectAsState()
  val savedTls by viewModel.manualTls.collectAsState()
  val form =
    rememberSaveable(saver = ManualGatewayFormState.Saver) {
      ManualGatewayFormState(secureByDefault = true).apply {
        // Without a scheme the parser reads only host and port, so an address with a path keeps its scheme.
        current?.let(::manualGatewayEndpoint)?.let {
          prefill(if (it.contextPath.isEmpty()) formatGatewayAuthority(it.host, it.port) else gatewayDisplayAddress(it), it.tlsEnabled)
        }
      }
    }
  val connect = rememberGatewayConnect(viewModel, current, onConnecting)
  SettingsPage(
    title = nativeString("Manual Gateway"),
    onBack = onBack,
    footer = {
      ClawSecondaryButton(
        text = nativeString("Save & connect"),
        enabled = form.address.isNotBlank() && !form.blocked,
        onClick = {
          form
            .resolve {
              resolveGatewayConnectPlan(
                useSetupCode = false,
                setupCode = "",
                savedManualHost = savedHost,
                savedManualPort = savedPort.toString(),
                savedManualTls = savedTls,
                manualHostInput = form.address,
                manualPortInput = "",
                manualTlsInput = form.secure,
                bootstrapTokenInput = "",
                tokenInput = form.token,
                passwordInput = form.password,
              )
            }?.let(connect)
        },
      )
    },
  ) {
    ConnectField(
      label = nativeString("Gateway address"),
      value = form.address,
      onValueChange = form::editAddress,
      placeholder = "gateway.example.test",
      keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, autoCorrectEnabled = false),
      modifier = Modifier.testTag("gateway-address"),
    )
    SettingsGroup {
      SettingsSwitchRow(title = nativeString("Use TLS"), checked = form.secure, onCheckedChange = form::chooseTls, icon = ImageVector.vectorResource(R.drawable.ic_symbol_lock))
    }
    when {
      form.blocked -> SettingsNote(nativeString("Turn on TLS for a remote Gateway."))
      !form.secure -> SettingsNote(nativeString("Traffic is unencrypted. Use only on a trusted private network."))
    }
    ConnectLabel(nativeString("Authentication"), inset = 16.dp)
    CredentialMethodPicker(form.method, form::chooseMethod, inset = 4.dp)
    ConnectField(
      label = if (form.method == GatewayCredentialMethod.Token) nativeString("Token") else nativeString("Password"),
      value = form.secret,
      onValueChange = form::editSecret,
      secret = true,
      modifier = Modifier.testTag("gateway-secret"),
    )
    form.error?.let { ConnectError(it) }
    ClawRow(nativeString("Use a setup code"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_key), emphasized = true, onClick = onUseSetupCode)
  }
}

internal fun gatewaySettingsSetupResetConfirmationText(): String =
  nativeString(
    "Replacing the setup code clears this phone's saved setup credentials and device tokens before reconnecting. This phone may need node capability approval again; continue only when you mean to pair with a fresh gateway setup code.",
  )
