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
  val isConnected by viewModel.isConnected.collectAsState()
  val controlPage by viewModel.gatewayControlPage.collectAsState()
  val gatewayName by viewModel.serverName.collectAsState()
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
  val keyboardVisible = WindowInsets.isImeVisible
  SideEffect { toolbar.keyboardVisible = keyboardVisible }
  ControlUiScreenFrame(
    title = nativeString("Terminal"),
    icon = SettingsRoute.Terminal.icon,
    onBack = onBack,
    modifier = Modifier.imePadding(),
    headerVisible = !pageHasToolbar,
  ) {
    val page = controlPage
    if (isConnected && page != null) {
      // Trust changes recreate the WebView; unrelated recompositions preserve live shells.
      key(page) {
        ControlUiWebView(
          page = page,
          url = terminalUrl(page.baseUrl),
          modifier = Modifier.fillMaxSize(),
          onUnhandledBack = onBack,
          terminalToolbar = toolbar,
        )
      }
    } else {
      ControlUiUnavailable(
        title = nativeString("Terminal needs a connected gateway"),
        detail = nativeString("Connect to your gateway to open a shell in the agent workspace."),
      )
    }
  }
}

/** Builds the terminal focus route without putting gateway credentials in the URL. */
internal fun terminalUrl(baseUrl: String): String = controlUiFocusUrlBuilder(baseUrl, "terminal").build().toString()
