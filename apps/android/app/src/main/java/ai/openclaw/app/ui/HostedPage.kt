package ai.openclaw.app.ui

import ai.openclaw.app.GatewayConnectionDisplay
import ai.openclaw.app.GatewayControlPage
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.animation.animateContentSize
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp

/** Where a hosted page can send someone when it cannot open. The shell provides it; other hosts offer only Back. */
internal class HostedPageExits(
  val openChat: () -> Unit,
  val openSessions: () -> Unit,
  val openFiles: () -> Unit,
  val openConnection: () -> Unit,
)

internal val LocalHostedPageExits = compositionLocalOf<HostedPageExits?> { null }

internal val GatewayConnectionDisplay.isConnecting: Boolean
  get() = !isConnected && statusText in setOf("Connecting…", "Reconnecting…")

/** Unknown [methods] mean an older Gateway, whose page reports its own availability. */
internal fun gatewayOffersAdminPage(
  methods: Set<String>?,
  isAdmin: Boolean,
  method: String,
): Boolean = methods == null || (isAdmin && method in methods)

/**
 * Decides whether a Gateway page can open and otherwise names the one thing that is in the way.
 * [unavailable] means this connection does not offer the page, which reconnecting cannot change.
 */
@Composable
internal fun HostedPage(
  name: String,
  page: GatewayControlPage?,
  isConnected: Boolean,
  gatewayName: String?,
  onBack: () -> Unit,
  isReconnecting: Boolean = false,
  unavailable: Boolean = false,
  unavailableDetail: String? = null,
  unavailableMessage: (@Composable () -> Unit)? = null,
  web: @Composable (page: GatewayControlPage, onAuthRefused: () -> Unit) -> Unit,
) {
  val exits = LocalHostedPageExits.current
  val gateway = gatewayName ?: nativeString("Gateway")
  var authRefused by remember(page) { mutableStateOf(false) }
  when {
    isReconnecting -> {
      WorkspacePending(nativeString("Reconnecting to \$name", gateway))
    }

    !isConnected -> {
      WorkspaceMessage(
        title = nativeString("\$name is offline", gateway),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_cloud_off),
        detail = nativeString("Connect to the Gateway to continue."),
      ) {
        exits?.let { ClawSecondaryButton(nativeString("Connection settings"), it.openConnection) }
      }
    }

    page?.tlsFingerprintSha256 != null -> {
      WorkspaceMessage(
        title = nativeString("\$page unavailable", name),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_lock),
        detail = nativeString("You can still use Chat and Files on \$name.", gateway),
      ) {
        ClawSecondaryButton(if (exits == null) nativeString("Go back") else nativeString("Back to chat"), exits?.openChat ?: onBack)
        exits?.let { ClawTextButton(nativeString("Open Files"), it.openFiles) }
        PinnedCertificateReason(name, gateway)
      }
    }

    unavailable && unavailableMessage != null -> {
      unavailableMessage()
    }

    unavailable -> {
      WorkspaceMessage(
        title = nativeString("\$page unavailable", name),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_block),
        detail = unavailableDetail,
      ) {
        ClawSecondaryButton(nativeString("Go back"), onBack)
      }
    }

    page == null || authRefused -> {
      WorkspaceMessage(
        title = nativeString("Reconnect to \$name", gateway),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_sync_problem),
        detail = nativeString("Open connection settings and reconnect to \$name.", gateway),
      ) {
        exits?.let { ClawSecondaryButton(nativeString("Connection settings"), it.openConnection) }
      }
    }

    else -> {
      web(page) { authRefused = true }
    }
  }
}

@Composable
private fun PinnedCertificateReason(
  name: String,
  gateway: String,
) {
  var open by rememberSaveable { mutableStateOf(false) }
  Column(modifier = Modifier.animateContentSize(), horizontalAlignment = Alignment.CenterHorizontally) {
    ClawTextButton(nativeString("Why can’t I open \$page?", name), onClick = { open = !open })
    if (open) {
      Text(
        text = nativeString("\$name uses a pinned certificate. The app can’t verify it in web pages.", gateway),
        modifier = Modifier.widthIn(max = 225.dp),
        style = ClawTheme.type.label.copy(fontWeight = FontWeight.Normal),
        color = ClawTheme.colors.textMuted,
        textAlign = TextAlign.Center,
      )
    }
  }
}
