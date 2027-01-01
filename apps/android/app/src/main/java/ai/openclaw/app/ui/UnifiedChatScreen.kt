package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.ui.chat.ChatOfflineNoticeKind
import ai.openclaw.app.ui.chat.ChatScreen
import ai.openclaw.app.ui.chat.LocalChatEndPull
import ai.openclaw.app.ui.design.ClawScaffold
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.unit.dp
import androidx.window.layout.DisplayFeature

@Composable
internal fun UnifiedChatShellScreen(
  viewModel: MainViewModel,
  showSidebarButton: Boolean,
  onOpenSidebar: () -> Unit,
  onOpenDashboard: (String) -> Unit,
  onOpenGatewaySettings: () -> Unit,
  onOpenProvidersModels: () -> Unit,
  onOpenSessions: () -> Unit = {},
  onOpenAutomation: ((jobId: String) -> Unit)? = null,
  chatUnobscured: Boolean,
  tabletopPanes: TabletopPaneBounds? = null,
  features: List<DisplayFeature> = emptyList(),
  offlineNotice: ChatOfflineNoticeKind,
  sessionActions: SessionActions? = null,
  onOpenAgents: () -> Unit = {},
) {
  val talkModeEnabled by viewModel.talkModeEnabled.collectAsState()
  LaunchedEffect(viewModel) { viewModel.refreshTalkSetupReadiness() }

  ClawScaffold(
    contentPadding = PaddingValues(start = 0.dp, top = 8.dp, end = 0.dp, bottom = 0.dp),
    contentWindowInsets = WindowInsets.safeDrawing,
  ) {
    CompositionLocalProvider(LocalChatEndPull provides chatEndPullTarget(viewModel, onOpenSessions, {})) {
      ChatScreen(
        viewModel = viewModel,
        offlineNotice = offlineNotice,
        talkActive = talkModeEnabled,
        showSidebarButton = showSidebarButton,
        onOpenSidebar = onOpenSidebar,
        onOpenDashboard = onOpenDashboard,
        onOpenGatewaySettings = onOpenGatewaySettings,
        onOpenProvidersModels = onOpenProvidersModels,
        onOpenAutomation = onOpenAutomation,
        chatUnobscured = chatUnobscured,
        tabletopPanes = tabletopPanes,
        features = features,
        onOpenSessions = onOpenSessions,
        sessionActions = sessionActions,
        onOpenAgents = onOpenAgents,
      )
    }
  }
}
