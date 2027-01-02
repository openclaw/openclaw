package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.SessionPageAccess
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawSecondaryButton
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.core.net.toUri
import java.util.Locale

/** Gateway Control UI dashboard for one chat session. */
@Composable
internal fun SessionDashboardScreen(
  viewModel: MainViewModel,
  sessionKey: String,
  onBack: () -> Unit,
) {
  val connection by viewModel.gatewayConnectionDisplay.collectAsState()
  val gatewayName by viewModel.serverName.collectAsState()
  val mainSessionKey by viewModel.mainSessionKey.collectAsState()
  val controlPage by viewModel.gatewayControlPage.collectAsState()
  val desktopObserveAvailable by viewModel.desktopObserveAvailable.collectAsState()
  val isAdmin by viewModel.operatorAdminScopeAvailable.collectAsState()
  val sessionOwnerAgentId by viewModel.chatSessionOwnerAgentId.collectAsState()
  val gatewayDefaultAgentId by viewModel.gatewayDefaultAgentId.collectAsState()
  val dashboardUrl =
    controlPage?.let { page ->
      sessionDashboardUrl(
        baseUrl = page.baseUrl,
        sessionKey = sessionKey,
        fallbackAgentId = sessionOwnerAgentId ?: gatewayDefaultAgentId,
      )
    }
  var showingDesktop by rememberSaveable(sessionKey) { mutableStateOf(false) }
  val exits = LocalHostedPageExits.current
  val name = nativeString("Dashboard")
  Box(Modifier.fillMaxSize()) {
    // The dashboard stays loaded behind the viewer, so Back returns to the same tab and position.
    ControlUiScreenFrame(
      title = name,
      modifier = if (showingDesktop) Modifier.clearAndSetSemantics {} else Modifier,
      onBack = onBack,
      headerActions = {
        if (desktopObserveAvailable && isAdmin && dashboardUrl != null) {
          ClawPlainIconButton(
            icon = ImageVector.vectorResource(R.drawable.ic_symbol_desktop_windows),
            contentDescription = nativeString("Open desktop"),
            onClick = { showingDesktop = true },
          )
        }
      },
    ) {
      HostedPage(
        name = name,
        page = controlPage,
        isConnected = connection.isConnected,
        gatewayName = gatewayName,
        onBack = onBack,
        isReconnecting = connection.isConnecting,
      ) { page, onAuthRefused ->
        var access by remember(page, sessionKey) { mutableStateOf(SessionPageAccess.Open) }
        LaunchedEffect(page, sessionKey) {
          val answer = viewModel.readSessionPageAccess(sessionKey, sessionOwnerAgentId ?: gatewayDefaultAgentId)
          // The main chat has no record until its first message, and its dashboard still opens.
          val isMain = sessionKey == mainSessionKey || sessionKey.lowercase() in setOf("main", "global")
          access = if (answer == SessionPageAccess.Missing && isMain) SessionPageAccess.Open else answer
        }
        when {
          access == SessionPageAccess.Denied -> {
            WorkspaceMessage(title = nativeString("No access to this dashboard"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_lock)) {
              ClawSecondaryButton(nativeString("Back to chat"), onBack)
            }
          }

          access == SessionPageAccess.Missing || dashboardUrl == null -> {
            WorkspaceMessage(title = nativeString("Chat not found"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_forum)) {
              exits?.let { ClawSecondaryButton(nativeString("Open Sessions"), it.openSessions) }
            }
          }

          else -> {
            key(page, dashboardUrl) {
              ControlUiWebView(
                page = page,
                url = dashboardUrl,
                modifier = Modifier.fillMaxSize(),
                interactive = !showingDesktop,
                onUnhandledBack = onBack,
                pageName = name,
                onAuthRefused = onAuthRefused,
              )
            }
          }
        }
      }
    }
    if (showingDesktop) {
      // The viewer covers this screen rather than pushing a shell tab, so it must
      // claim System Back itself; the shell handler would otherwise pop the whole dashboard.
      BackHandler { showingDesktop = false }
      Box(Modifier.fillMaxSize().pointerInput(Unit) {}) {
        DesktopScreen(viewModel = viewModel, session = sessionKey, onBack = { showingDesktop = false })
      }
    }
  }
}

/**
 * Only bare main/global keys are Gateway aliases. Canonical keys stay literal so
 * the device-owned main session cannot become the Gateway's main session or a slug.
 */
internal fun sessionDashboardUrl(
  baseUrl: String,
  sessionKey: String,
  fallbackAgentId: String? = null,
): String? {
  val rawKey = sessionKey.trim().takeIf(String::isNotEmpty) ?: return null
  val parts = rawKey.split(':')
  val canonical = rawKey.startsWith("agent:", ignoreCase = true)
  if (canonical && parts.size < 3) return null
  val rawAgentId = (if (canonical) parts[1] else fallbackAgentId)?.trim()?.takeIf(String::isNotEmpty) ?: return null
  val agentId = normalizeDashboardAgentId(rawAgentId)
  val segments = if (canonical) parts.drop(2) else parts
  if (segments.any(String::isEmpty)) return null
  val routeSegments =
    if (!canonical && (rawKey.equals("main", ignoreCase = true) || rawKey.equals("global", ignoreCase = true))) {
      emptyList()
    } else {
      listOf("~key") + segments.map(::encodeDashboardPathSegment)
    }
  val uri = baseUrl.trimEnd('/').toUri()
  val basePath = uri.encodedPath.orEmpty().trimEnd('/')
  val encodedRoute = (listOf("dashboard", encodeDashboardPathSegment(agentId)) + routeSegments).joinToString("/")
  return uri
    .buildUpon()
    .encodedPath("$basePath/$encodedRoute")
    .clearQuery()
    .fragment(null)
    .build()
    .toString()
}

private fun normalizeDashboardAgentId(agentId: String): String {
  val normalized =
    agentId
      .lowercase(Locale.ROOT)
      .replace(Regex("[^a-z0-9_-]+"), "-")
      .trim('-')
      .take(64)
  return normalized.ifEmpty { "main" }
}

private fun encodeDashboardPathSegment(segment: String): String =
  when (segment) {
    "." -> {
      "~dot"
    }

    ".." -> {
      "~dotdot"
    }

    else -> {
      android.net.Uri
        .encode(segment)
        .replace(".", "%2E")
        .let { encoded -> if (encoded.startsWith("~")) "~$encoded" else encoded }
    }
  }
