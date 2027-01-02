package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.ui.chat.ChatInfoScreen
import ai.openclaw.app.ui.chat.ChatOfflineNoticeKind
import ai.openclaw.app.ui.chat.ChatPluginHost
import ai.openclaw.app.ui.chat.ChatScreen
import ai.openclaw.app.ui.chat.LocalChatEndPull
import ai.openclaw.app.ui.chat.LocalChatWrapCode
import ai.openclaw.app.ui.design.ClawScaffold
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.unit.dp
import androidx.window.layout.DisplayFeature

@Composable
internal fun UnifiedChatShellScreen(
  viewModel: MainViewModel,
  showSidebarButton: Boolean,
  onOpenSidebar: () -> Unit,
  sessionActions: SessionActions,
  chatInfoOpen: Boolean,
  onOpenChatInfo: () -> Unit,
  onCloseChatInfo: () -> Unit,
  onOpenDashboard: (String) -> Unit,
  onOpenAutomation: (String) -> Unit,
  onOpenGatewaySettings: () -> Unit,
  onOpenProvidersModels: () -> Unit,
  onOpenSessions: () -> Unit = {},
  chatUnobscured: Boolean,
  tabletopPanes: TabletopPaneBounds? = null,
  features: List<DisplayFeature> = emptyList(),
  offlineNotice: ChatOfflineNoticeKind,
  onOpenAgents: () -> Unit = {},
) {
  val talkModeEnabled by viewModel.talkModeEnabled.collectAsState()
  val wrapCode by viewModel.chatWrapCodeLines.collectAsState()
  val selectionGeneration by viewModel.chatSelectionGeneration.collectAsState()
  val focusManager = LocalFocusManager.current
  if (chatInfoOpen) {
    val openedSelection = remember { selectionGeneration }
    LaunchedEffect(Unit) { focusManager.clearFocus() }
    // Details belong to the chat they were opened from, including across an agent or Gateway change.
    LaunchedEffect(selectionGeneration) { if (selectionGeneration != openedSelection) onCloseChatInfo() }
  }

  ChatPluginHost(viewModel, onOpenGatewaySettings, chatInfoOpen = chatInfoOpen) {
    ClawScaffold(
      // An unplaced chat keeps its reader, draft and running work, but draws nothing and leaves the accessibility tree.
      modifier =
        Modifier.layout { measurable, constraints ->
          val chat = measurable.measure(constraints)
          layout(chat.width, chat.height) { if (!chatInfoOpen) chat.place(0, 0) }
        },
      contentPadding = PaddingValues(start = 0.dp, top = 8.dp, end = 0.dp, bottom = 0.dp),
      contentWindowInsets = WindowInsets.safeDrawing,
    ) {
      CompositionLocalProvider(
        LocalChatEndPull provides chatEndPullTarget(viewModel, onOpenSessions, onOpenChatInfo),
        LocalChatWrapCode provides wrapCode,
      ) {
        ChatScreen(
          viewModel = viewModel,
          offlineNotice = offlineNotice,
          talkActive = talkModeEnabled,
          showSidebarButton = showSidebarButton,
          onOpenSidebar = onOpenSidebar,
          onOpenChatInfo = onOpenChatInfo,
          onOpenDashboard = onOpenDashboard,
          onOpenGatewaySettings = onOpenGatewaySettings,
          onOpenProvidersModels = onOpenProvidersModels,
          onOpenAutomation = onOpenAutomation,
          chatUnobscured = chatUnobscured && !chatInfoOpen,
          tabletopPanes = tabletopPanes,
          features = features,
          onOpenSessions = onOpenSessions,
          sessionActions = sessionActions,
          onOpenAgents = onOpenAgents,
        )
      }
    }
  }
  if (chatInfoOpen) {
    ChatInfoScreen(
      viewModel = viewModel,
      sessionActions = sessionActions,
      onBack = onCloseChatInfo,
      onOpenAutomation = onOpenAutomation,
      onOpenDashboard = onOpenDashboard,
    )
  }
}
