package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.gateway.GatewayProxyCredentials
import ai.openclaw.app.gateway.GatewayProxySaveResult
import ai.openclaw.app.gateway.browserOrigin
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.manualGatewayEndpoint
import ai.openclaw.app.ui.design.ClawIconBadge
import ai.openclaw.app.ui.design.ClawListItem
import ai.openclaw.app.ui.design.ClawPanel
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawSegmentedControl
import ai.openclaw.app.ui.design.ClawTextField
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Cloud
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.filled.QrCode2
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch

@Composable
internal fun GatewaySettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val context = LocalContext.current
  val uriHandler = LocalUriHandler.current
  val isNodeConnected by viewModel.isNodeConnected.collectAsState()
  val operatorAdminScopeAvailable by viewModel.operatorAdminScopeAvailable.collectAsState()
  val operatorRoleAllowsAdmin by viewModel.operatorRoleAllowsAdmin.collectAsState()
  val gatewayConnectionDisplay by viewModel.gatewayConnectionDisplay.collectAsState()
  val serverName by viewModel.serverName.collectAsState()
  val remoteAddress by viewModel.remoteAddress.collectAsState()
  val manualHost by viewModel.manualHost.collectAsState()
  val manualPort by viewModel.manualPort.collectAsState()
  val manualTls by viewModel.manualTls.collectAsState()
  val savedGateways by viewModel.pairedGateways.collectAsState()
  val signedInBrowserOrigins by viewModel.signedInBrowserOrigins.collectAsState()
  val activeGatewayStableId by viewModel.activeGatewayStableId.collectAsState()
  val connectedGatewayStableIds by viewModel.connectedGatewayStableIds.collectAsState()
  val discoveredGateways by viewModel.gateways.collectAsState()
  val pairedGateways = remember(savedGateways, discoveredGateways) { savedGateways.map { viewModel.gatewaySettingsEntry(it, discoveredGateways) } }
  val gatewayAgents by viewModel.gatewayAgents.collectAsState()
  val gatewayDefaultAgentId by viewModel.gatewayDefaultAgentId.collectAsState()
  val instanceId by viewModel.instanceId.collectAsState()
  var setupCode by remember { mutableStateOf("") }
  val savedAddress =
    pairedGateways
      .firstOrNull { it.stableId == activeGatewayStableId }
      ?.let(::manualGatewayEndpoint)
      ?.let { gatewayManualAddressForEditing(it.host, it.port.toString(), it.tlsEnabled) + it.contextPath }
      ?: gatewayManualAddressForEditing(manualHost.ifBlank { "127.0.0.1" }, manualPort.toString(), manualTls)
  var hostInput by remember(savedAddress) { mutableStateOf(savedAddress) }
  var tlsInput by remember(manualTls) { mutableStateOf(manualTls) }
  var tokenInput by remember { mutableStateOf("") }
  var bootstrapTokenInput by remember { mutableStateOf("") }
  var passwordInput by remember { mutableStateOf("") }
  var setupValidationText by remember { mutableStateOf<String?>(null) }
  var manualValidationText by remember { mutableStateOf<String?>(null) }
  var showDiagnostics by rememberSaveable { mutableStateOf(false) }
  var showDiscovery by rememberSaveable { mutableStateOf(false) }
  var showManual by rememberSaveable { mutableStateOf(false) }
  var showSetupCodeHelp by remember { mutableStateOf(false) }
  var pendingGatewayReview by remember { mutableStateOf<GatewayConnectPlan?>(null) }
  var pendingSetupResetPlan by remember { mutableStateOf<GatewayConnectPlan?>(null) }
  var pendingForgetStableId by remember { mutableStateOf<String?>(null) }
  var pendingProxyStableId by remember { mutableStateOf<String?>(null) }
  var proxySaving by remember { mutableStateOf(false) }
  var proxySaveFailure by remember { mutableStateOf<GatewayProxySaveResult?>(null) }
  var pendingRenameStableId by rememberSaveable { mutableStateOf<String?>(null) }
  val renameScope = rememberCoroutineScope()
  val transport =
    remember(hostInput, tlsInput) {
      gatewayManualTransportPresentation(
        hostInput = hostInput,
        requestedTls = tlsInput,
      )
    }

  pairedGateways.firstOrNull { it.stableId == pendingProxyStableId }?.let { entry ->
    val endpoint =
      GatewayEndpoint(
        stableId = entry.stableId,
        name = entry.displayName,
        host = entry.host.orEmpty(),
        port = entry.port ?: 443,
        tlsEnabled = entry.tls,
        contextPath = entry.contextPath,
      )

    fun saveProxyLogin(credentials: GatewayProxyCredentials?) {
      proxySaving = true
      proxySaveFailure = null
      renameScope.launch {
        val result = viewModel.saveGatewayProxyCredentials(endpoint, credentials)
        proxySaving = false
        if (result == GatewayProxySaveResult.SAVED) pendingProxyStableId = null else proxySaveFailure = result
      }
    }
    val principal = viewModel.gatewayProxyPrincipal(endpoint.stableId)
    GatewayProxyCredentialDialog(
      endpoint = endpoint,
      username = principal?.username.orEmpty(),
      configured = viewModel.hasGatewayProxyCredentials(endpoint.stableId),
      onCancel = { pendingProxyStableId = null },
      onSave = ::saveProxyLogin,
      onRemove = { saveProxyLogin(null) },
      leavingBrowser = viewModel.usesBrowserLogin(entry.stableId, entry.browserOrigin()),
      saveLabel = nativeString("Save"),
      saving = proxySaving,
      error =
        when (proxySaveFailure) {
          GatewayProxySaveResult.ACCOUNT_LOCKED -> gatewayProxyAccountLockedMessage()
          GatewayProxySaveResult.FAILED -> nativeString("Could not save proxy login. Try again.")
          GatewayProxySaveResult.SAVED, null -> null
        },
      usernameLocked = principal?.locked == true,
    )
  }

  fun saveAndConnect(plan: GatewayConnectPlan) {
    setupValidationText = null
    manualValidationText = null
    pendingGatewayReview = plan
  }

  pendingGatewayReview?.let { plan ->
    GatewayProxyConnectionReview(
      viewModel = viewModel,
      plan = plan,
      onCancel = { pendingGatewayReview = null },
      onConnect = { confirmed, browser ->
        pendingGatewayReview = null
        viewModel.saveGatewayConfigAndConnect(confirmed, launchBrowser = browser)
      },
    )
  }

  pendingSetupResetPlan?.let { plan ->
    FoldAwarePrompt(
      onDismissRequest = { pendingSetupResetPlan = null },
      title = nativeString("Replace gateway setup?"),
      text = {
        Text(
          gatewaySettingsSetupResetConfirmationText(),
          style = ClawTheme.type.body,
          color = ClawTheme.colors.text,
        )
      },
      actions = {
        TextButton(onClick = { pendingSetupResetPlan = null }) {
          Text(nativeString("Cancel"))
        }
        TextButton(
          onClick = {
            pendingSetupResetPlan = null
            saveAndConnect(plan)
          },
        ) {
          Text(nativeString("Replace setup"))
        }
      },
      containerColor = ClawTheme.colors.surface,
    )
  }

  pairedGateways.firstOrNull { it.stableId == pendingRenameStableId }?.let { entry ->
    var name by rememberSaveable(entry.stableId) { mutableStateOf(entry.localName.orEmpty()) }
    var saving by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    FoldAwarePrompt(
      onDismissRequest = { if (!saving) pendingRenameStableId = null },
      title = nativeString("Rename gateway"),
      text = {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
          Text(entry.address, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
          ClawTextField(
            value = name,
            onValueChange = {
              name = it
              failed = false
            },
            placeholder = entry.name,
            label = nativeString("Display name"),
            maxLines = 1,
            enabled = !saving,
          )
          Text(
            nativeString("Only on this phone. Leave empty to use the default name."),
            style = ClawTheme.type.caption,
            color = ClawTheme.colors.textMuted,
          )
          if (failed) {
            Text(nativeString("Could not save the name. Try again."), color = ClawTheme.colors.danger)
          }
        }
      },
      actions = {
        TextButton(enabled = !saving, onClick = { pendingRenameStableId = null }) { Text(nativeString("Cancel")) }
        TextButton(
          enabled = !saving,
          onClick = {
            saving = true
            renameScope.launch {
              if (viewModel.renameGateway(entry.stableId, name)) pendingRenameStableId = null else failed = true
              saving = false
            }
          },
        ) { Text(nativeString("Save")) }
      },
      containerColor = ClawTheme.colors.surface,
    )
  }

  pendingForgetStableId?.let { stableId ->
    val entry = pairedGateways.firstOrNull { it.stableId == stableId }
    val gatewayName = entry?.displayName ?: nativeString("this gateway")
    FoldAwarePrompt(
      onDismissRequest = { pendingForgetStableId = null },
      title = nativeString("Forget gateway?"),
      text = {
        Text(
          nativeString(
            "Remove \$gatewayName and its saved credentials from this phone?",
            gatewayName,
          ),
        )
      },
      actions = {
        TextButton(onClick = { pendingForgetStableId = null }) { Text(nativeString("Cancel")) }
        TextButton(
          onClick = {
            pendingForgetStableId = null
            viewModel.forgetGateway(stableId)
          },
        ) {
          Text(nativeString("Forget"))
        }
      },
      containerColor = ClawTheme.colors.surface,
    )
  }

  LaunchedEffect(viewModel) {
    viewModel.loadGatewaySettings()
  }

  fun connectGateway(useSetupCode: Boolean) {
    val plan =
      resolveGatewayConnectPlan(
        useSetupCode = useSetupCode,
        setupCode = if (useSetupCode) setupCode else "",
        savedManualHost = savedAddress,
        savedManualPort = manualPort.toString(),
        savedManualTls = manualTls,
        manualHostInput = hostInput,
        manualPortInput = manualPort.toString(),
        manualTlsInput = transport.effectiveTls,
        tokenInput = if (useSetupCode) "" else tokenInput,
        bootstrapTokenInput = if (useSetupCode) "" else bootstrapTokenInput,
        passwordInput = if (useSetupCode) "" else passwordInput,
      )
    if (plan == null) {
      val message = nativeString("Enter a valid setup code or gateway address.")
      if (useSetupCode) setupValidationText = message else manualValidationText = message
      return
    }
    if (plan.savedAuthAction == GatewaySavedAuthAction.REPLACE_SETUP) {
      pendingSetupResetPlan = plan
    } else {
      saveAndConnect(plan)
    }
  }

  SettingsDetailFrame(
    subtitle = nativeString("Connection between this phone and OpenClaw."),
    route = SettingsRoute.Gateway,
    onBack = onBack,
    trailingAction = {
      ClawPlainIconButton(
        icon = Icons.Default.QrCode2,
        contentDescription = nativeString("Scan QR"),
        onClick = viewModel::openGatewayAddition,
      )
    },
  ) {
    SettingsMetricPanel(
      rows =
        listOf(
          SettingsMetric(nativeString("Gateway"), pairedGateways.firstOrNull { it.stableId == activeGatewayStableId }?.localName ?: serverName?.takeIf { it.isNotBlank() } ?: nativeString("Home Gateway")),
          SettingsMetric(nativeString("Connection"), if (gatewayConnectionDisplay.isConnected) nativeString("Connected") else nativeString("Offline")),
          SettingsMetric(nativeString("Status"), gatewayStatusLabel(gatewayConnectionDisplay)),
        ),
    )
    // First-run hero: no paired gateways yet, so pairing is the primary action.
    if (gatewayShowsScanHero(pairedGateways.size)) {
      ClawPrimaryButton(
        text = nativeString("Scan QR to Pair"),
        onClick = viewModel::openGatewayAddition,
        modifier = Modifier.fillMaxWidth(),
        icon = Icons.Default.QrCode2,
      )
    }
    if (gatewayConnectionDisplay.isConnected && !operatorAdminScopeAvailable) {
      SettingsMessagePanel(
        title = nativeString("Limited Gateway access"),
        text = gatewayLimitedAccessUpgradeText(operatorRoleAllowsAdmin),
        spacing = 4.dp,
      )
    }
    gatewayConnectionDisplay.problem?.takeIf { it.isNetworkFailure }?.let { problem ->
      Text(
        text = recoveryGatewayAuthDetail(problem),
        style = ClawTheme.type.body,
        color = ClawTheme.colors.textMuted,
      )
      gatewayNetworkRecoveryHelpUrl(problem)?.let { url ->
        TextButton(onClick = { uriHandler.openUri(url) }) {
          Text(nativeString("Set up Tailscale"))
        }
      }
    }
    FlowRow(
      modifier = Modifier.fillMaxWidth(),
      horizontalArrangement = Arrangement.spacedBy(8.dp),
      verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
      ClawPrimaryButton(text = nativeString("Reconnect"), onClick = viewModel::refreshGatewayConnection, modifier = Modifier.weight(1f))
      ClawSecondaryButton(text = nativeString("Disconnect"), onClick = viewModel::disconnect, modifier = Modifier.weight(1f))
    }
    ClawPanel(verticalArrangement = Arrangement.spacedBy(4.dp)) {
      Text(text = nativeString("Gateways"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
      if (pairedGateways.isEmpty()) {
        Text(text = nativeString("No paired gateways."), style = ClawTheme.type.body, color = ClawTheme.colors.textMuted)
      } else {
        pairedGateways.forEachIndexed { index, entry ->
          if (index > 0) HorizontalDivider(color = ClawTheme.colors.border)
          ClawListItem(
            title = entry.displayName,
            subtitle = entry.address,
            maxLines = 2,
            leading = {
              ClawIconBadge(if (entry.stableId == activeGatewayStableId) Icons.Default.Check else Icons.Default.Cloud)
            },
            trailing = {
              Switch(
                modifier = Modifier.semantics { contentDescription = entry.displayName },
                checked = entry.stableId == activeGatewayStableId || entry.stableId in connectedGatewayStableIds,
                onCheckedChange = { enabled ->
                  viewModel.setGatewayConnectionEnabled(entry.stableId, enabled)
                },
                enabled = entry.stableId != activeGatewayStableId,
              )
            },
            onClick =
              if (entry.stableId == activeGatewayStableId) {
                null
              } else {
                { viewModel.switchToGateway(entry.stableId) }
              },
          )
          val browserAvailable = entry.tls && viewModel.gatewayProxyPrincipal(entry.stableId) == null
          val origin = entry.browserOrigin()
          val browserConfigured = viewModel.usesBrowserLogin(entry.stableId, origin)
          val browserSignedIn = browserConfigured && origin in signedInBrowserOrigins
          Text(
            when {
              browserSignedIn -> nativeString("Proxy authentication: Browser sign-in")
              browserConfigured -> nativeString("Proxy authentication: Browser sign-in (signed out)")
              viewModel.hasGatewayProxyCredentials(entry.stableId) -> nativeString("Proxy authentication: HTTP Basic")
              else -> nativeString("Proxy authentication: None")
            },
            style = ClawTheme.type.caption,
            color = ClawTheme.colors.textMuted,
          )
          FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
            TextButton(onClick = {
              proxySaveFailure = null
              pendingProxyStableId = entry.stableId
            }) { Text(if (browserSignedIn) nativeString("Change login") else nativeString("Edit")) }
            TextButton(onClick = { pendingRenameStableId = entry.stableId }) { Text(nativeString("Rename")) }
            TextButton(onClick = { pendingForgetStableId = entry.stableId }) { Text(nativeString("Forget")) }
          }
          if (browserAvailable && entry.host != null && entry.port != null) {
            val endpoint = GatewayEndpoint(entry.stableId, entry.name, entry.host, entry.port, tlsEnabled = true, contextPath = entry.contextPath)
            BrowserSignInButton(viewModel, endpoint, signedIn = browserSignedIn) { viewModel.signInToGateway(endpoint, it) }
          }
        }
      }
    }
    if (!gatewayShowsScanHero(pairedGateways.size)) {
      ClawSecondaryButton(
        text = nativeString("Add Gateway"),
        onClick = viewModel::openGatewayAddition,
        modifier = Modifier.fillMaxWidth(),
        icon = Icons.Default.QrCode2,
      )
    }
    Text(
      text = nativeString("Scan or paste a setup code to add another gateway."),
      style = ClawTheme.type.body,
      color = ClawTheme.colors.textMuted,
    )
    SettingsDisclosureButton(text = nativeString("Discovered"), expanded = showDiscovery, onClick = { showDiscovery = !showDiscovery })
    if (showDiscovery) {
      DisposableEffect(viewModel) {
        val discovery = viewModel.startGatewayDiscovery()
        onDispose { discovery.cancel() }
      }
      ClawPanel(verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs)) {
        if (discoveredGateways.isEmpty()) {
          Text(
            text = nativeString("No gateways found yet. Use manual setup if discovery is blocked."),
            style = ClawTheme.type.caption,
            color = ClawTheme.colors.textMuted,
          )
        } else {
          discoveredGateways.forEachIndexed { index, endpoint ->
            if (index > 0) HorizontalDivider(color = ClawTheme.colors.border)
            ClawListItem(
              title = pairedGateways.firstOrNull { it.stableId == endpoint.stableId }?.displayName ?: endpoint.name,
              subtitle = gatewayDiscoveredRowSubtitle(endpoint),
              maxLines = 2,
              leading = { ClawIconBadge(Icons.Default.Cloud) },
              trailing = {
                TextButton(onClick = { viewModel.connect(endpoint) }) {
                  Text(nativeString("Connect"))
                }
              },
              onClick = null,
            )
          }
        }
      }
    }
    SettingsDisclosureButton(text = nativeString("Diagnostics"), expanded = showDiagnostics, onClick = { showDiagnostics = !showDiagnostics })
    if (showDiagnostics) {
      SettingsMetricPanel(
        rows =
          listOf(
            SettingsMetric(nativeString("Node"), if (isNodeConnected) nativeString("Online") else nativeString("Offline")),
            SettingsMetric(
              nativeString("Access"),
              gatewayAccessLabel(
                isConnected = gatewayConnectionDisplay.isConnected,
                operatorAdminScopeAvailable = operatorAdminScopeAvailable,
              ),
            ),
            SettingsMetric(nativeString("Address"), remoteAddress?.takeIf { it.isNotBlank() } ?: nativeString("Not available")),
            SettingsMetric(nativeString("Discovered"), discoveredGateways.size.toString()),
            SettingsMetric(nativeString("Default Agent"), defaultAgentName(gatewayAgents, gatewayDefaultAgentId)),
            SettingsMetric(nativeString("Agents"), gatewayAgents.size.toString()),
            SettingsMetric(nativeString("Instance ID"), instanceId, copyable = true),
          ),
      )
      ClawSecondaryButton(
        text = nativeString("Diagnose"),
        onClick = {
          copyGatewayDiagnosticsReport(
            context = context,
            screen = "gateway settings",
            gatewayAddress = gatewayDiagnosticsEndpoint(remoteAddress, manualHost, manualPort, manualTls),
            statusText = gatewayStatusLabel(gatewayConnectionDisplay),
          )
        },
        modifier = Modifier.fillMaxWidth(),
      )
    }
    SettingsDisclosureButton(text = nativeString("Manual Gateway"), expanded = showManual, onClick = { showManual = !showManual })
    if (showManual) {
      // Adding an already saved gateway intentionally retains its credentials.
      // Manage Gateway keeps the explicit, confirmed setup-replacement path here.
      ClawPanel(verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs)) {
        Text(text = nativeString("Replace setup"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
        ClawTextField(
          value = setupCode,
          onValueChange = {
            setupCode = it
            setupValidationText = null
          },
          placeholder = "",
          label = nativeString("Setup code"),
          secret = true,
        )
        setupValidationText?.let {
          Text(text = it, style = ClawTheme.type.caption, color = ClawTheme.colors.warning)
        }
        ClawSecondaryButton(text = nativeString("Connect"), onClick = { connectGateway(useSetupCode = true) }, modifier = Modifier.fillMaxWidth(), icon = SettingsRoute.Gateway.icon)
        TextButton(onClick = { showSetupCodeHelp = !showSetupCodeHelp }) {
          Text(nativeString("Where do I get a setup code?"))
        }
        if (showSetupCodeHelp) {
          Text(
            text = nativeString("Android can scan or paste an existing setup code, but this gateway does not expose setup-code generation to the app yet. Generate the QR/code on the gateway host with openclaw qr, then scan it here or paste the setup code below."),
            style = ClawTheme.type.caption,
            color = ClawTheme.colors.textMuted,
          )
        }
      }
      ClawPanel(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        ClawTextField(
          value = hostInput,
          onValueChange = {
            hostInput = it
            manualValidationText = null
          },
          placeholder = "",
          label = nativeString("Gateway URL"),
          modifier = Modifier.fillMaxWidth(),
        )
        if (!hostInput.contains("://")) {
          Text(text = nativeString("Connection security"), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
          ClawSegmentedControl(
            options = listOf(false, true),
            selected = transport.effectiveTls,
            onSelect = { tlsInput = it },
            enabledOptions = if (transport.requiresTls) setOf(true) else setOf(false, true),
            optionLabel = { if (it) nativeString("Secure (TLS)") else nativeString("Unencrypted") },
          )
          transport.helperText?.let { helperText ->
            Text(
              text = helperText,
              style = ClawTheme.type.caption,
              color = ClawTheme.colors.textMuted,
            )
          }
        }
        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
          ClawTextField(
            value = tokenInput,
            onValueChange = {
              tokenInput = it
              manualValidationText = null
            },
            placeholder = "",
            label = nativeString("Token"),
            modifier = Modifier.weight(1f),
            secret = true,
          )
          ClawTextField(
            value = bootstrapTokenInput,
            onValueChange = {
              bootstrapTokenInput = it
              manualValidationText = null
            },
            placeholder = "",
            label = nativeString("Bootstrap"),
            modifier = Modifier.weight(1.05f),
            secret = true,
          )
        }
        ClawTextField(
          value = passwordInput,
          onValueChange = {
            passwordInput = it
            manualValidationText = null
          },
          placeholder = "",
          label = nativeString("Password"),
          secret = true,
        )
        manualValidationText?.let {
          Text(text = it, style = ClawTheme.type.caption, color = ClawTheme.colors.warning)
        }
        ClawPrimaryButton(
          text = nativeString("Save & Connect"),
          onClick = { connectGateway(useSetupCode = false) },
          modifier = Modifier.fillMaxWidth(),
        )
      }
    }
  }
}

@Composable
private fun SettingsDisclosureButton(
  text: String,
  expanded: Boolean,
  onClick: () -> Unit,
) {
  TextButton(onClick = onClick, modifier = Modifier.semantics { stateDescription = if (expanded) nativeString("Expanded") else nativeString("Collapsed") }) {
    Text(text)
    Spacer(modifier = Modifier.size(ClawTheme.spacing.xxs))
    Icon(
      imageVector = if (expanded) Icons.Default.KeyboardArrowUp else Icons.Default.KeyboardArrowDown,
      contentDescription = null,
      modifier = Modifier.size(ClawTheme.spacing.icon),
    )
  }
}

internal fun gatewayAccessLabel(
  isConnected: Boolean,
  operatorAdminScopeAvailable: Boolean,
): String =
  when {
    !isConnected -> nativeString("Not available")
    operatorAdminScopeAvailable -> nativeString("Full")
    else -> nativeString("Limited")
  }

internal fun gatewayLimitedAccessUpgradeText(roleAllowsAdmin: Boolean?): String =
  when (roleAllowsAdmin) {
    false -> {
      nativeString(
        "Your role on this Gateway does not include admin access, so pairing again will not change it. Ask a Gateway admin to change your role if you need settings and upgrades.",
      )
    }

    true -> {
      nativeString(
        "Your role allows admin access, but this connection was not granted it. To enable settings and upgrades, use a secure wss:// or Tailscale Serve Gateway, generate a full-access setup code in the web app or with openclaw qr, then scan or paste it below and reconnect.",
      )
    }

    null -> {
      nativeString(
        "Admin access can be limited by how this phone was paired or by your role on the Gateway. If it is the pairing, use a secure wss:// or Tailscale Serve Gateway, generate a full-access setup code in the web app or with openclaw qr, then scan or paste it below and reconnect to enable settings and upgrades. If it is your role, ask a Gateway admin.",
      )
    }
  }

internal fun gatewaySettingsSetupResetConfirmationText(): String =
  nativeString(
    "Replacing the setup code clears this phone's saved setup credentials and device tokens before reconnecting. This phone may need node capability approval again; continue only when you mean to pair with a fresh gateway setup code.",
  )

/** First-run pairing state: the hero scan CTA shows until a gateway is paired. */
internal fun gatewayShowsScanHero(pairedGatewayCount: Int): Boolean = pairedGatewayCount == 0

/** Discovered rows show the endpoint target so users can tell twins apart before connecting. */
internal fun gatewayDiscoveredRowSubtitle(endpoint: GatewayEndpoint): String = "${endpoint.host}:${endpoint.port}"
