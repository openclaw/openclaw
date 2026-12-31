package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.ui.chat.ChatOfflineNoticeKind
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.remember
import androidx.window.layout.DisplayFeature

@Composable
internal fun ShellDestination(
  viewModel: MainViewModel,
  nav: ShellNavigation,
  offlineNotice: ChatOfflineNoticeKind,
  tabletopPanes: TabletopPaneBounds?,
  features: List<DisplayFeature>,
  showSidebarButton: Boolean,
  chatUnobscured: () -> Boolean,
  onOpenSidebar: () -> Unit,
  onOpenCommand: () -> Unit,
) {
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
          onSelectTab = nav::selectTab,
          onOpenSettingsRoute = nav::openSettingsRoute,
          onOpenCommand = onOpenCommand,
        )
      }

<<<<<<< HEAD
    Tab.Chat -> {
      UnifiedChatShellScreen(
        offlineNotice = offlineNotice,
        viewModel = viewModel,
        tabletopPanes = tabletopPanes,
        features = features,
        showSidebarButton = showSidebarButton,
        onOpenSidebar = onOpenSidebar,
        onOpenDashboard = nav::openSessionDashboard,
        onOpenGatewaySettings = { nav.openSettingsRoute(SettingsRoute.Gateway) },
        onOpenProvidersModels = { nav.openDetailTab(Tab.ProvidersModels) },
        onOpenSessions = { nav.openDetailTab(Tab.Sessions) },
        chatUnobscured = chatUnobscured(),
      )
    }
=======
      Tab.Chat -> {
        UnifiedChatShellScreen(
          offlineNotice = offlineNotice,
          viewModel = viewModel,
          tabletopPanes = tabletopPanes,
          features = features,
          showSidebarButton = showSidebarButton,
          onOpenSidebar = onOpenSidebar,
          onOpenDashboard = nav::openSessionDashboard,
          onOpenGatewaySettings = { nav.openSettingsRoute(SettingsRoute.Gateway) },
          onOpenProvidersModels = { nav.openDetailTab(Tab.ProvidersModels) },
          chatUnobscured = chatUnobscured(),
        )
      }
>>>>>>> aff0038ca232 (improve(android): recover a missing or restricted hosted page without reconnecting)

      Tab.ProvidersModels -> {
        ProvidersModelsScreen(
          viewModel = viewModel,
          onBack = nav::back,
        )
      }

      Tab.Sessions -> {
        SessionsScreen(
          viewModel = viewModel,
          showSidebarButton = showSidebarButton,
          onOpenSidebar = onOpenSidebar,
          onOpenChat = { nav.selectTab(Tab.Chat) },
        )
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

<<<<<<< HEAD
<<<<<<< HEAD
    Tab.Settings -> {
      SettingsShellScreen(
        viewModel = viewModel,
        route = nav.settingsRoute,
        showSidebarButton = showSidebarButton,
        onOpenSidebar = onOpenSidebar,
        onRouteChange = nav::openNestedSettingsRoute,
        onOpenTab = nav::openDetailTab,
        onBack = nav::back,
        onOpenCommand = onOpenCommand,
      )
=======
=======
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
            onOpenChat = { nav.selectTab(Tab.Chat) },
          )
        }
      }

>>>>>>> bb3dee4e9756 (improve: open the right Gateway page from the Android app)
      Tab.Settings -> {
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
>>>>>>> aff0038ca232 (improve(android): recover a missing or restricted hosted page without reconnecting)
    }
  }
}
