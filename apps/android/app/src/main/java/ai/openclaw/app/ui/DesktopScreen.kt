package ai.openclaw.app.ui

import ai.openclaw.app.GatewayControlPage
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.i18n.nativeString
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.imePadding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier

/** Full-height viewer for a gateway-observable desktop source. */
@Composable
internal fun DesktopScreen(
  viewModel: MainViewModel,
  source: String? = null,
  session: String? = null,
  onBack: () -> Unit,
) {
  val connection by viewModel.gatewayConnectionDisplay.collectAsState()
  val gatewayName by viewModel.serverName.collectAsState()
  val methods by viewModel.gatewayMethods.collectAsState()
  val isAdmin by viewModel.operatorAdminScopeAvailable.collectAsState()
  val controlPage by viewModel.gatewayControlPage.collectAsState()
  var documentTitle by remember(controlPage, source, session) { mutableStateOf<String?>(null) }
  ControlUiScreenFrame(
    title = desktopTitle(documentTitle.takeIf { connection.isConnected }),
    onBack = onBack,
    // Keep the viewer's touch toolbar above the soft keyboard.
    modifier = Modifier.imePadding(),
    fullWidthContent = true,
  ) {
    DesktopViewer(
      page = controlPage,
      isConnected = connection.isConnected,
      source = source,
      session = session,
      gatewayName = gatewayName,
      isReconnecting = connection.isConnecting,
      unavailable = !gatewayOffersAdminPage(methods, isAdmin, "desktop.observe"),
      onDocumentTitle = { documentTitle = it },
      onBack = onBack,
    )
  }
}

/** The page names the machine it is showing. Any other title, such as the app name, says nothing about it. */
internal fun desktopTitle(documentTitle: String?): String {
  val desktop = nativeString("Desktop")
  return documentTitle?.takeIf { it.startsWith("$desktop · ") } ?: desktop
}

/** Shared viewer; native presentation never takes control or settles a pending question. */
@Composable
internal fun DesktopViewer(
  page: GatewayControlPage?,
  isConnected: Boolean,
  source: String? = null,
  session: String? = null,
  interactive: Boolean = true,
  gatewayName: String? = null,
  isReconnecting: Boolean = false,
  unavailable: Boolean = false,
  onDocumentTitle: ((String?) -> Unit)? = null,
  onBack: () -> Unit,
) {
  val name = nativeString("Desktop")
  HostedPage(
    name = name,
    page = page,
    isConnected = isConnected,
    gatewayName = gatewayName,
    onBack = onBack,
    isReconnecting = isReconnecting,
    unavailable = unavailable,
    unavailableDetail = nativeString("\$name doesn’t offer Desktop on this connection.", gatewayName ?: nativeString("Gateway")),
  ) { hosted, onAuthRefused ->
    // GatewayControlPage equality includes its native operator owner and the accepted TLS pin.
    key(hosted, source, session) {
      ControlUiWebView(
        page = hosted,
        url = desktopUrl(baseUrl = hosted.baseUrl, source = source, session = session),
        modifier = Modifier.fillMaxSize(),
        interactive = interactive,
        onLeaveRoute = {
          onBack()
          true
        },
        onDocumentTitle = onDocumentTitle,
        pageName = name,
        onAuthRefused = onAuthRefused,
      )
    }
  }
}

/** Builds the desktop focus route without putting gateway credentials in the URL. */
internal fun desktopUrl(
  baseUrl: String,
  source: String? = null,
  session: String? = null,
): String {
  val normalizedSource = source?.trim()?.takeIf(String::isNotEmpty)
  val normalizedSession = session?.trim()?.takeIf(String::isNotEmpty)
  val builder = controlUiFocusUrlBuilder(baseUrl, "desktop")
  when {
    normalizedSource != null -> builder.appendPath("source").appendPath(normalizedSource)
    normalizedSession != null -> builder.appendPath("session").appendPath(normalizedSession)
  }
  return builder.build().toString()
}
