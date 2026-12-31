package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.MainViewModel.GatewayAdditionRequest
import ai.openclaw.app.gateway.GatewayProxySaveResult
import ai.openclaw.app.gateway.formatGatewayAuthority
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTextField
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.DialogProperties
import java.util.concurrent.atomic.AtomicBoolean

private sealed interface GatewayAdditionStep {
  data object Methods : GatewayAdditionStep

  data object Manual : GatewayAdditionStep

  class Review(
    val config: GatewayConnectConfig,
    val previous: GatewayAdditionStep,
  ) : GatewayAdditionStep
}

/** Adding never touches the current connection: input stays in memory until Connect is confirmed. */
@Composable
internal fun GatewayAdditionDialog(
  viewModel: MainViewModel,
  request: GatewayAdditionRequest,
) {
  val active = remember(request) { AtomicBoolean(true) }
  val methods =
    rememberSaveable(request, saver = GatewaySetupMethodsState.Saver) {
      val pickImage = request.start == SetupMethodPage.Image
      GatewaySetupMethodsState(listOf(if (pickImage) SetupMethodPage.Methods else request.start), pickImage)
    }
  var step by remember(request) { mutableStateOf<GatewayAdditionStep>(GatewayAdditionStep.Methods) }
  var address by remember(request) { mutableStateOf("") }
  var token by remember(request) { mutableStateOf("") }
  var password by remember(request) { mutableStateOf("") }
  var error by remember(request) { mutableStateOf<String?>(null) }
  val handoff by viewModel.gatewayConnectionHandoff.collectAsState()
  val proxySaveFailure by request.proxySaveFailure.collectAsState()
  val savingProxy = handoff.pending && proxySaveFailure == null
  val gateways by viewModel.pairedGateways.collectAsState()

  fun isCurrent() = active.get() && viewModel.gatewayAdditionRequest.value === request

  fun cancel() {
    if (!savingProxy) viewModel.dismissGatewayAddition(request)
  }

  fun back() {
    if (savingProxy) return
    when (val current = step) {
      is GatewayAdditionStep.Review -> step = current.previous
      GatewayAdditionStep.Manual -> step = GatewayAdditionStep.Methods
      GatewayAdditionStep.Methods -> if (!methods.back()) cancel()
    }
  }
  DisposableEffect(request) {
    onDispose {
      active.set(false)
      methods.editCode("")
      token = ""
      password = ""
    }
  }

  fun stageManual() {
    if (!isCurrent()) return
    if (manualTokenLooksLikeSetupCode(token)) {
      error = nativeString("Use Enter setup code to paste a setup code.")
      return
    }
    val config = resolveGatewayConnectConfig(false, "", address, "", true, "", token, password)
    if (config == null) {
      val problem = composeGatewayManualUrl(address, "", true)?.let(::parseGatewayEndpointResult)?.error ?: GatewayEndpointValidationError.INVALID_URL
      error = gatewayEndpointValidationMessage(problem, GatewayEndpointInputSource.MANUAL)
    } else {
      step = GatewayAdditionStep.Review(config, GatewayAdditionStep.Manual)
    }
  }

  AppDialog(
    onDismissRequest = ::back,
    properties = DialogProperties(dismissOnClickOutside = false, usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
  ) {
    FoldAwareContent(
      features = rememberWindowDisplayFeatures(),
      modifier = Modifier.background(ClawTheme.colors.canvas).testTag("gateway-addition"),
    ) {
      when (val current = step) {
        GatewayAdditionStep.Methods -> {
          GatewaySetupMethods(
            state = methods,
            onBack = ::back,
            onManual = { step = GatewayAdditionStep.Manual },
            onSetupCode = { code, source ->
              val config = resolveGatewayConnectConfig(true, code, "", "", false, "", "", "")
              when {
                !isCurrent() -> Unit
                config == null -> methods.reject(setupCodeRejection(null, source))
                else -> step = GatewayAdditionStep.Review(config, GatewayAdditionStep.Methods)
              }
            },
          )
        }

        GatewayAdditionStep.Manual -> {
          ConnectPage(
            title = nativeString("Manual setup"),
            onBack = ::back,
            primary = { fill -> ClawPrimaryButton(text = nativeString("Continue"), onClick = ::stageManual, modifier = fill) },
          ) {
            Column(Modifier.padding(horizontal = 12.dp, vertical = 16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
              ClawTextField(
                outlined = true,
                value = address,
                onValueChange = {
                  address = it
                  error = null
                },
                placeholder = "",
                label = nativeString("Gateway URL"),
                modifier = Modifier.testTag("gateway-add-address"),
              )
              ClawTextField(
                outlined = true,
                value = token,
                onValueChange = {
                  token = it
                  error = null
                },
                placeholder = "",
                label = nativeString("Token (optional)"),
                secret = true,
              )
              ClawTextField(
                outlined = true,
                value = password,
                onValueChange = {
                  password = it
                  error = null
                },
                placeholder = "",
                label = nativeString("Password (optional)"),
                secret = true,
              )
              error?.let { Text(it, color = ClawTheme.colors.warning) }
            }
          }
        }

        is GatewayAdditionStep.Review -> {
          ConnectPage(title = nativeString("Connect to Gateway?"), onBack = ::back) {
            Column(Modifier.padding(horizontal = 12.dp, vertical = 16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
              val config = current.config
              val endpoint = config.endpoint
              var proxyAction by rememberGatewayProxyAction(viewModel, endpoint, config)
              GatewayProxyAuthentication(viewModel, endpoint, proxyAction, { proxyAction = it }, enabled = !handoff.pending)
              Text(nativeString("Connect to this gateway?"), style = ClawTheme.type.section)
              Text((if (config.tls) "wss://" else "ws://") + formatGatewayAuthority(config.host, config.port) + config.contextPath, modifier = Modifier.testTag("gateway-add-preview"))
              Text(nativeString("Your current connection stays unchanged until you choose Connect."), style = ClawTheme.type.body)
              if (gateways.any { it.stableId == endpoint.stableId }) {
                Text(nativeString("Already saved. Your saved connection settings will be used."), style = ClawTheme.type.caption)
              }
              proxySaveFailure?.let { failure ->
                Text(
                  if (failure == GatewayProxySaveResult.ACCOUNT_LOCKED) gatewayProxyAccountLockedMessage() else nativeString("Could not save proxy login. Try again."),
                  color = ClawTheme.colors.warning,
                  modifier = Modifier.testTag("gateway-add-proxy-error"),
                )
              }

              fun connect(
                action: GatewayProxyAuthAction,
                browser: LaunchBrowserSignIn? = null,
              ) {
                if (isCurrent()) viewModel.saveGatewayConfigAndConnect(GatewayConnectPlan(config, GatewaySavedAuthAction.REPLACE_SETUP, action), request, browser)
              }
              if (proxyAction == GatewayProxyAuthAction.Browser) {
                BrowserSignInButton(viewModel, endpoint, enabled = !handoff.pending) { connect(GatewayProxyAuthAction.Keep, it) }
              } else {
                ClawPrimaryButton(
                  text = if (proxySaveFailure == null) nativeString("Connect") else nativeString("Retry connection"),
                  enabled = !handoff.pending,
                  onClick = confirmBrowserExit(proxyAction != GatewayProxyAuthAction.Keep && viewModel.leavesBrowserLogin(endpoint, proxyAction)) { connect(proxyAction) },
                  modifier = Modifier.fillMaxWidth().testTag("gateway-add-connect"),
                )
              }
              ClawTextButton(text = nativeString("Cancel"), onClick = ::cancel, enabled = !savingProxy)
            }
          }
        }
      }
    }
  }
}
