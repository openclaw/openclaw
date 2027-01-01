package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.ui.chat.ChatOfflineNoticeKind
import androidx.compose.runtime.Composable
import androidx.compose.runtime.MutableState
import androidx.window.layout.DisplayFeature

@Composable
internal fun ShellDestination(
  viewModel: MainViewModel,
  nav: ShellNavigation,
  collapsedSessionKeysState: MutableState<Set<String>>,
  offlineNotice: ChatOfflineNoticeKind,
  tabletopPanes: TabletopPaneBounds?,
  features: List<DisplayFeature>,
  showSidebarButton: Boolean,
  chatUnobscured: () -> Boolean,
  onOpenSidebar: () -> Unit,
  onOpenCommand: () -> Unit,
) {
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
        collapsedSessionKeysState = collapsedSessionKeysState,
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
  }
}
