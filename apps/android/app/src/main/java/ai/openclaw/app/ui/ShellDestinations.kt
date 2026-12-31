package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.ui.chat.ChatOfflineNoticeKind
import androidx.compose.runtime.Composable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.window.layout.DisplayFeature

@Composable
internal fun ShellDestination(
  viewModel: MainViewModel,
  nav: ShellNavigation,
  sessionActions: SessionActions,
  onOpenSession: (ChatSessionEntry) -> Unit,
  offlineNotice: ChatOfflineNoticeKind,
  tabletopPanes: TabletopPaneBounds?,
  features: List<DisplayFeature>,
  showSidebarButton: Boolean,
  chatUnobscured: () -> Boolean,
  onOpenSidebar: () -> Unit,
  onOpenCommand: () -> Unit,
) {
  val pageStates = rememberSaveableStateHolder()
  when (nav.activeTab) {
    Tab.Overview -> {
      OverviewScreen(
        viewModel = viewModel,
        showSidebarButton = showSidebarButton,
        onOpenSidebar = onOpenSidebar,
        onOpenTab = nav::openDetailTab,
        onOpenSessions = nav::openSessions,
        onOpenSession = onOpenSession,
        onOpenSettingsRoute = nav::openSettingsRoute,
        onOpenCommand = onOpenCommand,
      )
    }

    Tab.Chat -> {
      UnifiedChatShellScreen(
        offlineNotice = offlineNotice,
        viewModel = viewModel,
        tabletopPanes = tabletopPanes,
        features = features,
        showSidebarButton = showSidebarButton,
        onOpenSidebar = onOpenSidebar,
        sessionActions = sessionActions,
        chatInfoOpen = nav.chatInfoOpen,
        onOpenChatInfo = nav::openChatInfo,
        onCloseChatInfo = nav::closeChatInfo,
        onOpenDashboard = nav::openSessionDashboard,
        onOpenAutomation = nav::openAutomation,
        onOpenGatewaySettings = { nav.openSettingsRoute(SettingsRoute.Gateway) },
        onOpenProvidersModels = { nav.openDetailTab(Tab.ProvidersModels) },
        chatUnobscured = chatUnobscured(),
        onOpenSessions = { nav.openDetailTab(Tab.Sessions) },
        onOpenAgents = { nav.openSettingsRoute(SettingsRoute.Agents) },
      )
    }

    Tab.ProvidersModels -> {
      ProvidersModelsScreen(
        viewModel = viewModel,
        onBack = nav::back,
      )
    }

    Tab.Sessions -> {
      pageStates.SaveableStateProvider(Tab.Sessions.name) {
        SessionsScreen(
          viewModel = viewModel,
          filter = nav.sessionFilter,
          onFilterChange = { nav.sessionFilter = it },
          showSidebarButton = showSidebarButton,
          onOpenSidebar = onOpenSidebar,
          sessionActions = sessionActions,
          boardOpen = nav.sessionBoard,
          onBoardOpenChange = { nav.sessionBoard = it },
          onOpenSession = onOpenSession,
          onNewChat = {
            viewModel.startNewChat(worktree = false)
            nav.openDetailTab(Tab.Chat)
          },
          onOpenSearch = onOpenCommand,
          onOpenAutomations = { nav.openSettingsRoute(SettingsRoute.CronJobs) },
          onOpenGateway = { nav.openSettingsRoute(SettingsRoute.Gateway) },
        )
      }
    }

    Tab.Files -> {
      WorkspaceFilesScreen(
        viewModel = viewModel,
        onBack = nav::back,
      )
    }

    Tab.Dashboard -> {
      SessionDashboardScreen(
        viewModel = viewModel,
        sessionKey = nav.dashboardSessionKey,
        onBack = nav::back,
      )
    }

    Tab.Settings -> {
      nav.automationJobId?.let { jobId ->
        CronJobDetailSettingsScreen(viewModel = viewModel, jobId = jobId, jobName = null, onBack = nav::back)
        return
      }
      SettingsShellScreen(
        viewModel = viewModel,
        route = nav.settingsRoute,
        showSidebarButton = showSidebarButton,
        onOpenSidebar = onOpenSidebar,
        onRouteChange = nav::openSettingsRouteFromHome,
        onBack = nav::back,
        onOpenCommand = onOpenCommand,
      )
    }
  }
}
