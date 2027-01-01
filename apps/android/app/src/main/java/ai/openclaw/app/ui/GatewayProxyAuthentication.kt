package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.gateway.GatewayProxyCredentials
import ai.openclaw.app.gateway.browserSessionOrigin
import ai.openclaw.app.gateway.formatGatewayAuthority
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawTextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.vectorResource
import ai.openclaw.app.gateway.gatewayProxyDestination as canonicalGatewayProxyDestination

internal fun gatewayProxyAccountLockedMessage(): String = nativeString("To use a different proxy account, forget this Gateway and add it again.")

/** The address as a person would type it: the default port says nothing. */
internal fun gatewayDisplayAddress(endpoint: GatewayEndpoint): String {
  val scheme = if (endpoint.tlsEnabled) "https" else "http"
  val authority = formatGatewayAuthority(endpoint.host, endpoint.port).removeSuffix(if (endpoint.tlsEnabled) ":443" else ":80")
  return "$scheme://$authority${endpoint.contextPath}"
}

/** Confirms the destination and its proxy login over any setup step, before anything connects. */
@Composable
internal fun GatewayProxyConnectionReview(
  viewModel: MainViewModel,
  plan: GatewayConnectPlan,
  onCancel: () -> Unit,
  note: String? = null,
  onConnect: (GatewayConnectPlan, LaunchBrowserSignIn?) -> Unit,
) {
  val review = rememberGatewayDestinationReview(viewModel, plan.config)
  ConnectDialog(onDismissRequest = { if (!review.back()) onCancel() }, title = nativeString("Connect to Gateway?")) {
    GatewayDestinationReview(viewModel, review, onCancel = onCancel, note = note) { action, browser ->
      onConnect(if (browser == null) plan.copy(proxyAuthAction = action) else plan, browser)
    }
  }
}

private enum class GatewayReviewPage { Destination, Basic, Browser }

internal class GatewayDestinationReviewState(
  val config: GatewayConnectConfig,
  private val actionState: MutableState<GatewayProxyAuthAction>,
) {
  val endpoint: GatewayEndpoint = config.endpoint
  var action by actionState
  private var page by mutableStateOf(GatewayReviewPage.Destination)
  internal val showsBasic get() = page == GatewayReviewPage.Basic
  internal val showsBrowser get() = page == GatewayReviewPage.Browser

  // Choosing HTTP Basic is not a login yet; it still needs credentials.
  var basicChosen by mutableStateOf(false)
    private set

  fun chooseBasic(configured: Boolean) {
    if (configured || basicChosen) openBasic() else basicChosen = true
  }

  fun choose(action: GatewayProxyAuthAction) {
    basicChosen = false
    this.action = action
  }

  fun openBasic() {
    page = GatewayReviewPage.Basic
  }

  fun openBrowser() {
    page = GatewayReviewPage.Browser
  }

  fun back(): Boolean = (page != GatewayReviewPage.Destination).also { page = GatewayReviewPage.Destination }
}

@Composable
internal fun rememberGatewayDestinationReview(
  viewModel: MainViewModel,
  config: GatewayConnectConfig,
): GatewayDestinationReviewState {
  val action = rememberGatewayProxyAction(viewModel, config.endpoint, config)
  return remember(config, action) { GatewayDestinationReviewState(config, action) }
}

/** The address, then who may pass its proxy. Choosing here only stages the login; [onConnect] is the first effect. */
@Composable
internal fun GatewayDestinationReview(
  viewModel: MainViewModel,
  state: GatewayDestinationReviewState,
  onCancel: () -> Unit,
  modifier: Modifier = Modifier,
  onBack: () -> Unit = onCancel,
  enabled: Boolean = true,
  error: String? = null,
  note: String? = null,
  onConnect: (GatewayProxyAuthAction, LaunchBrowserSignIn?) -> Unit,
) {
  val endpoint = state.endpoint
  val action = state.action
  val gateways by viewModel.pairedGateways.collectAsState()
  val name = gateways.firstOrNull { it.stableId == endpoint.stableId }?.displayName ?: endpoint.host
  val principal = viewModel.gatewayProxyPrincipal(endpoint.stableId)
  val savedBasic = viewModel.hasGatewayProxyCredentials(endpoint.stableId)
  val configured = action is GatewayProxyAuthAction.Save || (action == GatewayProxyAuthAction.Keep && savedBasic)
  val destination = rememberProxyDestination(endpoint)
  val savedBrowser = viewModel.usesBrowserLogin(endpoint.stableId, destination?.browserSessionOrigin())
  val browser = action == GatewayProxyAuthAction.Browser || (action == GatewayProxyAuthAction.Keep && savedBrowser)

  if (state.showsBasic) {
    GatewayProxyLoginScreen(
      endpoint = endpoint,
      username = (action as? GatewayProxyAuthAction.Save)?.credentials?.username ?: principal?.username.orEmpty(),
      configured = configured,
      usernameLocked = principal?.locked == true,
      onCancel = { state.back() },
      onSave = {
        state.choose(GatewayProxyAuthAction.Save(it))
        state.back()
      },
      modifier = modifier,
    )
    return
  }
  if (state.showsBrowser) {
    BrowserSignInReview(viewModel, endpoint, name, onBack = { state.back() }, modifier = modifier, enabled = enabled) { onConnect(GatewayProxyAuthAction.Keep, it) }
    return
  }

  val connect = confirmBrowserExit(action != GatewayProxyAuthAction.Browser && viewModel.leavesBrowserLogin(endpoint, action)) { onConnect(action, null) }
  ConnectPage(
    title = nativeString("Connect to Gateway?"),
    onBack = onBack,
    modifier = modifier,
    secondary = { ClawTextButton(text = nativeString("Cancel"), onClick = onCancel, modifier = it, enabled = enabled) },
    primary = {
      if (state.basicChosen) {
        ClawPrimaryButton(text = nativeString("Configure"), onClick = state::openBasic, modifier = it, enabled = enabled)
      } else if (action == GatewayProxyAuthAction.Browser) {
        ClawPrimaryButton(text = nativeString("Sign in"), onClick = state::openBrowser, modifier = it.testTag("gateway-connect"), enabled = enabled)
      } else {
        ClawPrimaryButton(text = if (error == null) nativeString("Connect") else nativeString("Retry connection"), onClick = connect, modifier = it.testTag("gateway-connect"), enabled = enabled)
      }
    },
  ) {
    ConnectLabel(nativeString("Gateway address"))
    ConnectPanel(
      ImageVector.vectorResource(if (endpoint.tlsEnabled) R.drawable.ic_symbol_lock else R.drawable.ic_symbol_lock_open),
      name,
      detail = gatewayDisplayAddress(endpoint),
      modifier = Modifier.testTag("gateway-destination"),
    )
    if (destination == null) {
      ConnectNote(
        if (endpoint.tlsEnabled) nativeString("Proxy sign-in isn’t available for this address.") else nativeString("Traffic on this connection is not encrypted."),
      )
    } else {
      ConnectLabel(nativeString("Proxy login"))
      ConnectChoices(
        listOfNotNull(
          ConnectChoice(nativeString("None"), selected = !state.basicChosen && !browser && !configured, enabled = enabled) { state.choose(GatewayProxyAuthAction.Remove) },
          ConnectChoice(
            nativeString("HTTP Basic"),
            selected = state.basicChosen || configured,
            detail = if (configured) (action as? GatewayProxyAuthAction.Save)?.credentials?.username ?: principal?.username else null,
            enabled = enabled,
          ) { state.chooseBasic(configured) },
          ConnectChoice(nativeString("Browser sign-in"), selected = browser && !state.basicChosen, enabled = enabled) { state.choose(GatewayProxyAuthAction.Browser) }
            .takeIf { principal == null && !savedBasic },
        ),
      )
      ConnectNote(nativeString("Proxy sign-in is separate from Gateway pairing."))
    }
    note?.let { ConnectNote(it) }
    error?.let { ConnectError(it, Modifier.testTag("gateway-connect-error")) }
  }
}

@Composable
internal fun rememberProxyDestination(endpoint: GatewayEndpoint) = remember(endpoint) { runCatching { canonicalGatewayProxyDestination(endpoint) }.getOrNull() }

@Composable
internal fun rememberGatewayProxyAction(
  viewModel: MainViewModel,
  endpoint: GatewayEndpoint,
  config: GatewayConnectConfig,
): MutableState<GatewayProxyAuthAction> {
  val signedIn by viewModel.signedInBrowserOrigins.collectAsState()
  val origin = rememberProxyDestination(endpoint)?.browserSessionOrigin()
  val requiresLogin = origin !in signedIn && viewModel.usesBrowserLogin(endpoint.stableId, origin)
  return remember(config, requiresLogin) { mutableStateOf(if (requiresLogin) GatewayProxyAuthAction.Browser else GatewayProxyAuthAction.Keep) }
}

/** Credentials for the HTTPS proxy in front of a Gateway. Saved passwords are never read back into the form. */
@Composable
internal fun GatewayProxyLoginScreen(
  endpoint: GatewayEndpoint,
  username: String,
  configured: Boolean,
  onCancel: () -> Unit,
  onSave: (GatewayProxyCredentials) -> Unit,
  modifier: Modifier = Modifier,
  onRemove: (() -> Unit)? = null,
  saveLabel: String = nativeString("Continue"),
  saving: Boolean = false,
  error: String? = null,
  usernameLocked: Boolean = false,
  leavingBrowser: Boolean = false,
) {
  var usernameInput by remember(endpoint) { mutableStateOf(username) }
  var passwordInput by remember(endpoint) { mutableStateOf("") }
  val credentials = runCatching { GatewayProxyCredentials(usernameInput, passwordInput) }.getOrNull()
  val supported = rememberProxyDestination(endpoint) != null
  val save = confirmBrowserExit(leavingBrowser) { credentials?.let(onSave) }
  ConnectPage(
    title = nativeString("Proxy sign-in"),
    onBack = { if (!saving) onCancel() },
    modifier = modifier,
    secondary = { ClawTextButton(text = nativeString("Cancel"), onClick = onCancel, modifier = it, enabled = !saving) },
    primary = {
      ClawPrimaryButton(text = saveLabel, onClick = save, modifier = it.testTag("proxy-save"), enabled = !saving && supported && credentials != null, loading = saving)
    },
  ) {
    ConnectLabel(nativeString("Proxy address"))
    ConnectPanel(
      ImageVector.vectorResource(if (supported) R.drawable.ic_symbol_lock else R.drawable.ic_symbol_lock_open),
      gatewayDisplayAddress(endpoint),
      modifier = Modifier.testTag("proxy-destination"),
    )
    if (!supported) ConnectNote(nativeString("HTTP Basic requires a verified HTTPS connection."))
    ConnectLabel(nativeString("HTTP Basic"))
    ConnectField(label = nativeString("Username"), value = usernameInput, onValueChange = { usernameInput = it }, modifier = Modifier.testTag("proxy-username"), enabled = !saving && !usernameLocked)
    if (usernameLocked) ConnectNote(gatewayProxyAccountLockedMessage())
    ConnectField(
      label = if (configured) nativeString("Replacement password") else nativeString("Password"),
      value = passwordInput,
      onValueChange = { passwordInput = it },
      secret = true,
      modifier = Modifier.testTag("proxy-password"),
      enabled = !saving,
    )
    error?.let { ConnectError(it) }
    if (onRemove != null) {
      ClawRow(nativeString("Remove login"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_delete_outline), enabled = !saving, onClick = confirmBrowserExit(leavingBrowser, onRemove))
    }
  }
}
