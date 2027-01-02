package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.i18n.nativeString
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier

/**
 * Full-height terminal surface: embeds the gateway-served terminal-only
 * Control UI focus document (`/focus/terminal`, the same ghostty-web surface the
 * desktop Control UI uses) for the currently connected gateway.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun TerminalSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val connection by viewModel.gatewayConnectionDisplay.collectAsState()
  val gatewayName by viewModel.serverName.collectAsState()
  val controlPage by viewModel.gatewayControlPage.collectAsState()
  val methods by viewModel.gatewayMethods.collectAsState()
  val isAdmin by viewModel.operatorAdminScopeAvailable.collectAsState()
  val currentBack by rememberUpdatedState(onBack)
  val fileChooser = rememberTerminalFileChooser()
  var pageHasToolbar by remember { mutableStateOf(false) }
  val toolbar =
    remember {
      TerminalToolbarBridge(
        gatewayName = { gatewayName.orEmpty() },
        onVisibleChange = { pageHasToolbar = it },
        onBack = { currentBack() },
        fileChooser = fileChooser,
      )
    }
  val name = nativeString("Terminal")
  val keyboardVisible = WindowInsets.isImeVisible
  SideEffect { toolbar.keyboardVisible = keyboardVisible }
  ControlUiScreenFrame(
    title = name,
    onBack = onBack,
    modifier = Modifier.imePadding(),
    headerVisible = !pageHasToolbar,
    fullWidthContent = pageHasToolbar,
  ) {
    HostedPage(
      name = name,
      page = controlPage,
      isConnected = connection.isConnected,
      gatewayName = gatewayName,
      onBack = onBack,
      isReconnecting = connection.isConnecting,
      unavailable = !gatewayOffersAdminPage(methods, isAdmin, "terminal.open"),
      unavailableDetail = nativeString("\$name doesn’t offer a terminal on this connection.", gatewayName ?: nativeString("Gateway")),
    ) { page, onAuthRefused ->
      // Trust changes recreate the WebView; unrelated recompositions preserve live shells.
      key(page) {
        ControlUiWebView(
          page = page,
          url = terminalUrl(page.baseUrl),
          modifier = Modifier.fillMaxSize(),
          pageName = name,
          onAuthRefused = onAuthRefused,
          onUnhandledBack = onBack,
          terminalToolbar = toolbar,
        )
      }
    }
  }
}

/** Builds the terminal focus route without putting gateway credentials in the URL. */
internal fun terminalUrl(baseUrl: String): String = controlUiFocusUrlBuilder(baseUrl, "terminal").build().toString()
