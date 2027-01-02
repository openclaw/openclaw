package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.ui.chat.ChatOfflineNoticeKind
import ai.openclaw.app.ui.design.ClawTopBarNavigation
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.remember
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
  val gatewayId = viewModel.activeGatewayStableId.collectAsState().value
  val pageStates = rememberSaveableStateHolder()
  val exits =
    remember(nav) {
      HostedPageExits(
        openChat = { nav.selectTab(Tab.Chat) },
        openSessions = { nav.openDetailTab(Tab.Sessions) },
        openFiles = { nav.openDetailTab(Tab.Files) },
        openConnection = { nav.openSettingsRoute(SettingsRoute.Gateway) },
      )
    }
  CompositionLocalProvider(LocalHostedPageExits provides exits) {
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
          chatInfoOpen = nav.chatInfoOpen,
          onOpenChatInfo = nav::openChatInfo,
          onCloseChatInfo = nav::closeChatInfo,
          onOpenDashboard = nav::openSessionDashboard,
          onOpenAutomation = { id -> nav.openAutomation(id, gatewayId) },
          onOpenGatewaySettings = { nav.openSettingsRoute(SettingsRoute.GatewayConnection) },
          onOpenProvidersModels = { nav.openDetailTab(Tab.ProvidersModels) },
          onOpenSessions = { nav.openDetailTab(Tab.Sessions) },
          chatUnobscured = chatUnobscured(),
          sessionActions = sessionActions,
          onOpenAgents = { nav.openSettingsRoute(SettingsRoute.Agents) },
        )
      }

      Tab.ProvidersModels -> {
        ProvidersModelsScreen(
          viewModel = viewModel,
          onBack = nav::back,
          onOpenRoute = nav::openSettingsRoute,
          navigation = ClawTopBarNavigation.Menu.takeIf { showSidebarButton },
          onNavigate = onOpenSidebar,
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
              if (viewModel.startNewChat()) nav.openDetailTab(Tab.Chat)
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
          onConnectionSettings = { nav.openSettingsRoute(SettingsRoute.Gateway) },
        )
      }

      Tab.Dashboard -> {
        SessionDashboardScreen(
          viewModel = viewModel,
          sessionKey = nav.dashboardSessionKey,
          onBack = nav::back,
        )
      }

      Tab.DashboardPages -> {
        val hosted = nav.dashboardPage
        if (hosted == null) {
          DashboardPagesScreen(
            onBack = nav::back,
            onOpenPage = nav::openDashboardPage,
            onOpenAutomations = { nav.openSettingsRoute(SettingsRoute.CronJobs) },
          )
        } else {
          DashboardPageScreen(
            viewModel = viewModel,
            page = hosted,
            onBack = nav::back,
            onOpenChat = { nav.openDetailTab(Tab.Chat) },
          )
        }
      }

      Tab.Settings -> {
        if (!nav.automationMatchesGateway(gatewayId)) {
          LaunchedEffect(nav, gatewayId) { if (!nav.automationMatchesGateway(viewModel.activeGatewayStableId.value)) nav.back() }
          return@CompositionLocalProvider
        }
        CompositionLocalProvider(
          LocalShellLinks provides
            ShellLinks(
              openMenu = onOpenSidebar.takeIf { showSidebarButton },
              openGateway = { nav.openSettingsRoute(SettingsRoute.Gateway) },
              openFiles = { nav.openDetailTab(Tab.Files) },
              openChat = { sessionKey, agentId ->
                viewModel.switchChatSession(sessionKey, agentId)
                nav.selectTab(Tab.Chat)
              },
              automationJobId = nav.automationJobId,
              openAutomationFromList = nav::openAutomationFromList,
            ),
        ) {
          SettingsShellScreen(
            viewModel = viewModel,
            route = nav.settingsRoute,
            showSidebarButton = showSidebarButton,
            onOpenSidebar = onOpenSidebar,
            onRouteChange = nav::openNestedSettingsRoute,
            onOpenTab = { tab -> if (tab == Tab.Dashboard) nav.openDashboardPages() else nav.openDetailTab(tab) },
            onBack = nav::back,
            onOpenCommand = onOpenCommand,
          )
        }
      }
    }
  }
}
