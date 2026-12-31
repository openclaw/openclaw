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
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawTextButton
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch

private enum class ProxyLoginKind {
  None,
  Basic,
  Browser,
}

private enum class ProxyLoginPage {
  Method,
  Basic,
  Browser,
  EndSession,
  Remove,
}

/** The proxy login of one saved Gateway. Choosing a method changes nothing until its own page confirms it. */
@Composable
internal fun SavedGatewayLoginScreen(
  viewModel: MainViewModel,
  entry: GatewayRegistryEntry,
  onBack: () -> Unit,
) {
  val scope = rememberCoroutineScope()
  val signedInOrigins by viewModel.signedInBrowserOrigins.collectAsState()
  val endpoint =
    remember(entry) {
      GatewayEndpoint(
        stableId = entry.stableId,
        name = entry.displayName,
        host = entry.host.orEmpty(),
        port = entry.port ?: 443,
        tlsEnabled = entry.tls,
        contextPath = entry.contextPath,
      )
    }
  val origin = entry.browserOrigin()
  // The saved login decides what a change clears, even after a nearby Gateway moved to another address.
  val browserLogin = viewModel.leavesBrowserLogin(endpoint, GatewayProxyAuthAction.Remove)
  val basicLogin = viewModel.hasGatewayProxyCredentials(entry.stableId)
  val signedIn = browserLogin && origin in signedInOrigins
  val current =
    when {
      browserLogin -> ProxyLoginKind.Browser
      basicLogin -> ProxyLoginKind.Basic
      else -> ProxyLoginKind.None
    }
  var chosen by rememberSaveable(entry.stableId, current) { mutableStateOf(current) }
  // A review only holds for the address it showed. Pass open and back as lambdas: Compose treats two
  // references to a local function as equal, so a skipped child would keep changing the old page.
  var page by rememberSaveable(entry.stableId, gatewayDisplayAddress(endpoint)) { mutableStateOf(ProxyLoginPage.Method) }
  var saving by remember { mutableStateOf(false) }
  var failure by remember { mutableStateOf<GatewayProxySaveResult?>(null) }
  val browser =
    rememberBrowserSignIn(viewModel, endpoint) {
      page = ProxyLoginPage.Method
      viewModel.signInToGateway(endpoint, it)
    }
  val principal = viewModel.gatewayProxyPrincipal(entry.stableId)
  val error =
    when (failure) {
      GatewayProxySaveResult.ACCOUNT_LOCKED -> gatewayProxyAccountLockedMessage()
      GatewayProxySaveResult.FAILED -> nativeString("Could not save proxy login. Try again.")
      GatewayProxySaveResult.SAVED, null -> null
    }

  fun open(next: ProxyLoginPage) {
    failure = null
    page = next
  }

  fun back() {
    if (saving) return
    if (page == ProxyLoginPage.Method) onBack() else open(ProxyLoginPage.Method)
  }

  fun save(credentials: GatewayProxyCredentials?) {
    saving = true
    failure = null
    scope.launch {
      val result = viewModel.saveGatewayProxyCredentials(endpoint, credentials)
      saving = false
      if (result == GatewayProxySaveResult.SAVED) page = ProxyLoginPage.Method else failure = result
    }
  }

  BackHandler(enabled = page != ProxyLoginPage.Method) { back() }
  when (page) {
    ProxyLoginPage.Method -> {
      ProxyLoginMethodScreen(
        entry = entry,
        endpoint = endpoint,
        current = current,
        chosen = chosen,
        browserAvailable = browser != null && principal == null && !basicLogin,
        signedIn = signedIn,
        browser = browser,
        onChoose = { chosen = it },
        onOpen = { open(it) },
        onBack = { back() },
      )
    }

    ProxyLoginPage.Basic -> {
      ProxyCredentialsScreen(
        endpoint = endpoint,
        savedUsername = principal?.username.orEmpty(),
        usernameLocked = principal?.locked == true,
        configured = basicLogin,
        leavingBrowser = browserLogin,
        saving = saving,
        error = error,
        onSave = { if (it == null) back() else save(it) },
        onRemove = { open(ProxyLoginPage.Remove) },
        onBack = { back() },
      )
    }

    ProxyLoginPage.Browser -> {
      SettingsPage(
        title = nativeString("Browser sign-in"),
        onBack = { back() },
        footer = {
          SplitFooter {
            ClawTextButton(text = nativeString("Cancel"), onClick = { back() })
            ClawPrimaryButton(text = nativeString("Open browser"), onClick = { browser?.launch?.invoke() }, enabled = browser != null && !browser.changing)
          }
        },
      ) {
        SettingsPrompt(ImageVector.vectorResource(R.drawable.ic_symbol_open_in_browser), nativeString("Sign in to the proxy"), gatewayDisplayAddress(endpoint))
        SettingsCopy(nativeString("Return to OpenClaw after signing in."))
        browser?.startWarning?.invoke()?.let { SettingsNote(it) }
      }
    }

    ProxyLoginPage.EndSession -> {
      SettingsPage(
        title = nativeString("Proxy login"),
        onBack = { back() },
        footer = {
          ClawTextButton(text = nativeString("Cancel"), onClick = { back() })
          ClawSecondaryButton(
            text = nativeString("End session"),
            onClick = {
              browser?.signOut?.invoke()
              back()
            },
          )
        },
      ) {
        SettingsPrompt(
          ImageVector.vectorResource(R.drawable.ic_symbol_logout),
          nativeString("End the browser session?"),
          nativeString("You’ll need to sign in again to use this proxy for \$gatewayName.", entry.displayName),
        )
        browser?.let { SettingsNote(it.signOutWarning) }
      }
    }

    ProxyLoginPage.Remove -> {
      SettingsPage(
        title = nativeString("Proxy login"),
        onBack = { back() },
        footer = {
          ClawTextButton(text = nativeString("Cancel"), onClick = { back() }, enabled = !saving)
          ClawPrimaryButton(text = nativeString("Remove"), onClick = { save(null) }, enabled = !saving, loading = saving, destructive = true)
        },
      ) {
        SettingsPrompt(
          ImageVector.vectorResource(R.drawable.ic_symbol_key_off),
          nativeString("Remove proxy login?"),
          nativeString("This removes the saved proxy authentication for \$gatewayName from this phone.", entry.displayName),
        )
        if (browserLogin) SettingsNote(browserLeaveWarning())
        error?.let { ConnectError(it) }
      }
    }
  }
}

@Composable
private fun ProxyLoginMethodScreen(
  entry: GatewayRegistryEntry,
  endpoint: GatewayEndpoint,
  current: ProxyLoginKind,
  chosen: ProxyLoginKind,
  browserAvailable: Boolean,
  signedIn: Boolean,
  browser: BrowserSignIn?,
  onChoose: (ProxyLoginKind) -> Unit,
  onOpen: (ProxyLoginPage) -> Unit,
  onBack: () -> Unit,
) {
  val secure = rememberProxyDestination(endpoint) != null
  val finishSigningOut = browser?.finishSigningOut?.takeIf { browser.signOutPending }
  SettingsPage(
    title = nativeString("Proxy login"),
    onBack = onBack,
    footer = {
      val fill = Modifier.fillMaxWidth()
      if (finishSigningOut != null) {
        ClawPrimaryButton(text = nativeString("Finish signing out"), onClick = finishSigningOut, modifier = fill)
        return@SettingsPage
      }
      when (chosen) {
        ProxyLoginKind.Browser -> ClawPrimaryButton(text = nativeString("Review browser sign-in"), onClick = { onOpen(ProxyLoginPage.Browser) }, modifier = fill, enabled = browser?.changing == false)
        ProxyLoginKind.Basic -> ClawPrimaryButton(text = nativeString("Edit credentials"), onClick = { onOpen(ProxyLoginPage.Basic) }, modifier = fill)
        ProxyLoginKind.None -> ClawSecondaryButton(text = nativeString("Remove login"), onClick = { onOpen(ProxyLoginPage.Remove) }, modifier = fill, enabled = current != ProxyLoginKind.None)
      }
    },
  ) {
    SettingsGroup {
      SettingsRow(
        title = entry.displayName,
        icon = ImageVector.vectorResource(if (secure) R.drawable.ic_symbol_lock else R.drawable.ic_symbol_lock_open),
        detail = gatewayDisplayAddress(endpoint),
      )
    }
    SettingsGroup(title = nativeString("Proxy authentication"), exclusive = true) {
      SettingsRadioRow(title = nativeString("None"), selected = chosen == ProxyLoginKind.None, onClick = { onChoose(ProxyLoginKind.None) }, enabled = finishSigningOut == null)
      SettingsRadioRow(title = nativeString("HTTP Basic"), selected = chosen == ProxyLoginKind.Basic, onClick = { onChoose(ProxyLoginKind.Basic) }, enabled = secure && finishSigningOut == null)
      if (browserAvailable) {
        SettingsRadioRow(title = nativeString("Browser sign-in"), selected = chosen == ProxyLoginKind.Browser, onClick = { onChoose(ProxyLoginKind.Browser) }, enabled = finishSigningOut == null)
      }
    }
    browser?.error?.let { ConnectError(it) }
    if (signedIn && finishSigningOut == null) {
      ClawRow(nativeString("End browser session"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_logout), emphasized = true, enabled = browser?.changing == false, onClick = { onOpen(ProxyLoginPage.EndSession) })
    }
    if (!secure) SettingsNote(nativeString("HTTP Basic requires a verified HTTPS connection."))
    SettingsNote(nativeString("Changing proxy accounts may require forgetting this Gateway and adding it again."))
  }
}

/** Editing without a new password keeps the saved one, so leaving everything untouched saves nothing. */
@Composable
private fun ProxyCredentialsScreen(
  endpoint: GatewayEndpoint,
  savedUsername: String,
  usernameLocked: Boolean,
  configured: Boolean,
  leavingBrowser: Boolean,
  saving: Boolean,
  error: String?,
  onSave: (GatewayProxyCredentials?) -> Unit,
  onRemove: () -> Unit,
  onBack: () -> Unit,
) {
  var username by remember(endpoint) { mutableStateOf(savedUsername) }
  var password by remember(endpoint) { mutableStateOf("") }
  val credentials = runCatching { GatewayProxyCredentials(username, password) }.getOrNull()?.takeIf { password.isNotEmpty() }
  val unchanged = configured && password.isEmpty() && username == savedUsername
  SettingsPage(
    title = nativeString("Proxy login"),
    onBack = onBack,
    footer = {
      SplitFooter {
        ClawTextButton(text = nativeString("Cancel"), onClick = onBack, enabled = !saving)
        ClawPrimaryButton(
          text = nativeString("Save"),
          onClick = { onSave(credentials) },
          modifier = Modifier.testTag("proxy-save"),
          enabled = !saving && (credentials != null || unchanged),
          loading = saving,
        )
      }
    },
  ) {
    SettingsCopy(nativeString("HTTPS proxy for \$address", gatewayDisplayAddress(endpoint).substringAfter("://")))
    ConnectField(
      label = nativeString("Username"),
      value = username,
      onValueChange = { username = it },
      filled = true,
      enabled = !saving && !usernameLocked,
      modifier = Modifier.testTag("proxy-username"),
    )
    ConnectField(
      label = nativeString("Password"),
      value = password,
      onValueChange = { password = it },
      placeholder = if (configured) "••••••••••••" else "",
      secret = true,
      filled = true,
      enabled = !saving,
      modifier = Modifier.testTag("proxy-password"),
    )
    when {
      leavingBrowser -> SettingsNote(browserLeaveWarning())
      usernameLocked -> SettingsNote(gatewayProxyAccountLockedMessage())
      configured -> SettingsNote(nativeString("Keep the current password unless changing it."))
    }
    error?.let { ConnectError(it) }
    if (configured) {
      ClawRow(nativeString("Remove login"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_delete_outline), emphasized = true, enabled = !saving, onClick = onRemove)
    }
  }
}

@Composable
private fun SplitFooter(actions: @Composable () -> Unit) {
  FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalArrangement = Arrangement.spacedBy(8.dp)) { actions() }
}

/** Leaves the current Gateway and returns to setup. Every saved connection stays for later. */
@Composable
internal fun SignOutScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val gateways by viewModel.pairedGateways.collectAsState()
  val activeStableId by viewModel.activeGatewayStableId.collectAsState()
  val connectedStableIds by viewModel.connectedGatewayStableIds.collectAsState()
  val name = gateways.firstOrNull { it.stableId == activeStableId }?.displayName
  SettingsPage(
    title = nativeString("Sign out"),
    onBack = onBack,
    footer = {
      ClawTextButton(text = nativeString("Cancel"), onClick = onBack)
      ClawSecondaryButton(text = nativeString("Sign out"), onClick = viewModel::returnToGatewaySetup)
    },
  ) {
    SettingsPrompt(
      ImageVector.vectorResource(R.drawable.ic_symbol_logout),
      if (name == null) nativeString("Return to setup?") else nativeString("Disconnect from \$gatewayName?", name),
      if (connectedStableIds.size > 1) {
        nativeString("All connected Gateways disconnect and you’ll return to setup. Saved Gateways stay on this phone.")
      } else {
        nativeString("You’ll return to setup. Saved Gateways stay on this phone.")
      },
    )
  }
}
