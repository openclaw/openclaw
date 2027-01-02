package ai.openclaw.app.ui

import ai.openclaw.app.HomeDestination
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.ui.chat.rememberChatOfflineNotice
import ai.openclaw.app.ui.design.ClawDesignTheme
import ai.openclaw.app.ui.design.ClawTheme
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.rememberDrawerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.window.layout.DisplayFeature
import kotlinx.coroutines.launch

internal enum class Tab {
  Overview,
  Chat,
  Sessions,
  Settings,
  ProvidersModels,
  Files,
  Dashboard,
  DashboardPages,
}

@Composable
fun ShellScreen(
  viewModel: MainViewModel,
  modifier: Modifier = Modifier,
  features: List<DisplayFeature> = emptyList(),
) {
  val appearanceThemeMode by viewModel.appearanceThemeMode.collectAsState()
  val appearanceThemeFamily by viewModel.appearanceThemeFamily.collectAsState()
  val appearanceAccentArgb by viewModel.appearanceAccentArgb.collectAsState()
  val gatewayAccentArgb by viewModel.gatewayAccentArgb.collectAsState()
  val shellDark = appearanceThemeMode.isDark(systemDark = isSystemInDarkTheme())
  OpenClawSystemBarAppearance(lightAppearance = !shellDark)
  ClawDesignTheme(dark = shellDark, family = appearanceThemeFamily, accentArgb = appearanceAccentArgb ?: gatewayAccentArgb) {
    val nav = rememberSaveable(saver = ShellNavigation.Saver) { ShellNavigation() }
    var commandOpen by rememberSaveable { mutableStateOf(false) }
    var conversationScreenWasActive by rememberSaveable { mutableStateOf(false) }
    val pendingTrust by viewModel.pendingGatewayTrust.collectAsState()
    val gatewayAddition by viewModel.gatewayAdditionRequest.collectAsState()
    val shareAwaitingChat by viewModel.shareAwaitingChat.collectAsState()
    FoldAwareContent(
      features = features,
      modifier = modifier.background(ClawTheme.colors.canvas),
      sidebarPanesEnabled = pendingTrust == null,
      tabletopEnabled = nav.activeTab == Tab.Chat && !commandOpen && pendingTrust == null,
    ) { foldBounds ->
      val sidebarPanes = foldBounds.sidebar
      val permanentSidebar = sidebarPanes != null
      // Mode changes discard modal operations and their drag state, not the two content slots.
      val sidebarDrawerState = key(permanentSidebar) { rememberDrawerState(initialValue = DrawerValue.Closed) }
      val drawerScope = key(sidebarDrawerState) { rememberCoroutineScope() }
      val openSidebar: () -> Unit = {
        if (!permanentSidebar) drawerScope.launch { sidebarDrawerState.open() }
      }
      val closeSidebar: () -> Unit = {
        if (!permanentSidebar) drawerScope.launch { sidebarDrawerState.close() }
      }
      val openChat: () -> Unit = {
        commandOpen = false
        nav.selectTab(Tab.Chat)
        closeSidebar()
      }
      val requestedHomeDestination by viewModel.requestedHomeDestination.collectAsState()
      val runtimeInitialized by viewModel.runtimeInitialized.collectAsState()
      val gatewayAgents by viewModel.gatewayAgents.collectAsState()
      val gatewayDefaultAgentId by viewModel.gatewayDefaultAgentId.collectAsState()
      val chatSessionOwnerAgentId by viewModel.chatSessionOwnerAgentId.collectAsState()
      val chatSessions by viewModel.chatSessions.collectAsState()
      val chatSessionKey by viewModel.chatSessionKey.collectAsState()
      val gatewayConnectionDisplay by viewModel.gatewayConnectionDisplay.collectAsState()
      val activeGatewayStableId by viewModel.activeGatewayStableId.collectAsState()
      val offlineNotice = key(activeGatewayStableId) { rememberChatOfflineNotice(gatewayConnectionDisplay) }

      LaunchedEffect(requestedHomeDestination) {
        val destination = requestedHomeDestination ?: return@LaunchedEffect
        // HomeDestination is a one-shot command from launch intents and settings
        // actions; consume it after translating to local shell state.
        val route = viewModel.requestedSettingsRoute.value
        if (route != null) {
          // Detail requests must retain their origin before any top-level tab selection.
          nav.openSettingsRoute(route)
          viewModel.clearRequestedSettingsRoute()
        } else {
          nav.selectTab(
            when (destination) {
              HomeDestination.Connect -> Tab.Overview
              HomeDestination.Chat, HomeDestination.Voice -> Tab.Chat
              HomeDestination.Settings -> Tab.Settings
            },
          )
        }
        closeSidebar()
        viewModel.clearRequestedHomeDestination()
      }

      LaunchedEffect(nav.activeTab, runtimeInitialized) {
        val conversationScreenActive = nav.activeTab == Tab.Chat
        if (conversationScreenActive || conversationScreenWasActive || runtimeInitialized) {
          viewModel.setVoiceScreenActive(conversationScreenActive)
        }
        conversationScreenWasActive = conversationScreenActive
      }

      BackHandler(
        enabled =
          (
            permanentSidebar ||
              (
                sidebarDrawerState.currentValue == DrawerValue.Closed &&
                  sidebarDrawerState.targetValue == DrawerValue.Closed
              )
          ) &&
            nav.activeTab != Tab.Overview,
      ) {
        val parent = nav.returnToParent(chatSessionKey, chatSessions, activeGatewayStableId)
        if (parent == null) nav.back() else viewModel.switchChatSession(parent.key, parent.ownerAgentId)
      }

      BackHandler(enabled = commandOpen) {
        commandOpen = false
      }

      val keyboardController = LocalSoftwareKeyboardController.current

      @OptIn(ExperimentalLayoutApi::class)
      val keyboardOpen = WindowInsets.isImeVisible

      // Back closes an open keyboard before it navigates. The keyboard's own Back callback wins
      // only if it registered after ours; navigation that enables while the keyboard is open, or
      // a keyboard that registers none, would otherwise leave the screen. Joining when the
      // keyboard opens makes this the newest app callback.
      if (keyboardOpen) {
        BackHandler { keyboardController?.hide() }
      }

      LaunchedEffect(commandOpen, pendingTrust, sidebarDrawerState) {
        if (commandOpen || pendingTrust != null) closeSidebar()
      }

      val sessionActions = rememberSessionActions(viewModel)
      val openSession: (ChatSessionEntry) -> Unit = { session ->
        commandOpen = false
        viewModel.switchChatSession(session.key, session.ownerAgentId)
        nav.openSession(session, chatSessions, activeGatewayStableId)
      }
      val selectedAgentId = chatSessionOwnerAgentId ?: gatewayDefaultAgentId
      val homeSessionKey = viewModel.homeSessionKey()
      val activeSidebarDestination =
        when (nav.activeTab) {
          Tab.Chat -> SidebarDestination.Home.takeIf { chatSessionKey == homeSessionKey }
          Tab.Sessions -> if (nav.sessionFilter == SessionFilter.Activity) SidebarDestination.Activity else SidebarDestination.Threads
          Tab.Settings -> SidebarDestination.entries.firstOrNull { it.settingsRoute == nav.settingsRoute } ?: SidebarDestination.Settings
          else -> SidebarDestination.entries.firstOrNull { it.tab == nav.activeTab }
        }
      val selectSidebarDestination: (SidebarDestination) -> Unit = { destination ->
        commandOpen = false
        val route = destination.settingsRoute
        if (route != null) {
          nav.openSettingsRoute(route)
        } else {
          if (destination == SidebarDestination.Home && homeSessionKey != null) {
            viewModel.switchChatSession(homeSessionKey, selectedAgentId)
          }
          nav.selectTab(destination.tab ?: error("Missing sidebar route for $destination"))
          destination.sessionFilter?.let { nav.sessionFilter = it }
        }
        closeSidebar()
      }

      Box(modifier = Modifier.fillMaxSize().background(ClawTheme.colors.canvas)) {
        SidebarNavigationShell(
          drawerState = sidebarDrawerState,
          sidebarPanes = sidebarPanes,
          sidebarBand = foldBounds.sidebarBand,
          gesturesEnabled = !commandOpen,
          drawerContent = {
            OpenClawSidebar(
              viewModel = viewModel,
              agents = gatewayAgents,
              selectedAgentId = selectedAgentId,
              sessions = chatSessions,
              activeSessionKey = chatSessionKey,
              activeDestination = activeSidebarDestination,
              connection = gatewayConnectionDisplay,
              visible =
                pendingTrust == null &&
                  (permanentSidebar || (!commandOpen && (sidebarDrawerState.isOpen || sidebarDrawerState.targetValue == DrawerValue.Open))),
              onClose = closeSidebar,
              onOpenSessionActions = sessionActions::openMenu,
              onNewSession = {
                if (viewModel.startNewChat()) openChat()
              },
              onOpenSearch = { commandOpen = true },
              onSelectAgent = { agentId ->
                viewModel.openAgentHome(agentId)
                openChat()
              },
              onSelectSession = { session ->
                openSession(session)
                closeSidebar()
              },
              onSelectCatalogSession = { session ->
                viewModel.continueSessionCatalogEntry(session) { continued ->
                  if (continued) openChat()
                }
              },
              onCreateCatalogSession = { catalogId ->
                openChat()
                viewModel.createSessionCatalogEntry(catalogId)
              },
              onSelectDestination = selectSidebarDestination,
            )
          },
        ) {
          ShellDestination(
            viewModel = viewModel,
            nav = nav,
            sessionActions = sessionActions,
            onOpenSession = openSession,
            offlineNotice = offlineNotice,
            tabletopPanes = foldBounds.tabletop,
            features = features,
            showSidebarButton = !permanentSidebar,
            chatUnobscured = {
              !commandOpen && pendingTrust == null && gatewayAddition == null && shareAwaitingChat == null &&
                (permanentSidebar || (sidebarDrawerState.currentValue == DrawerValue.Closed && sidebarDrawerState.targetValue == DrawerValue.Closed))
            },
            onOpenSidebar = openSidebar,
            onOpenCommand = { commandOpen = true },
          )
          if (commandOpen) {
            GlobalSearchScreen(
              viewModel = viewModel,
              onDismiss = { commandOpen = false },
              onOpenPage = { page ->
                when (page) {
                  is SearchPage.Destination -> {
                    nav.openDetailTab(checkNotNull(page.destination.tab))
                    page.destination.sessionFilter?.let { nav.sessionFilter = it }
                  }

                  is SearchPage.Settings -> {
                    when {
                      // Keep the provider command on its standalone screen; entering
                      // Settings detail would also start the Home summary refreshes.
                      page.route == SettingsRoute.ProvidersModels -> nav.openDetailTab(Tab.ProvidersModels)

                      page.route != SettingsRoute.Home && nav.activeTab == Tab.Settings && nav.settingsRoute == SettingsRoute.Home -> nav.openNestedSettingsRoute(page.route)

                      else -> nav.openSettingsRoute(page.route)
                    }
                  }
                }
                commandOpen = false
              },
              onOpenSession = openSession,
              onOpenMessage = { hit ->
                viewModel.openChatMessage(hit)
                nav.selectTab(Tab.Chat)
                commandOpen = false
              },
            )
          }
        }

        SessionActionsHost(sessionActions, viewModel, onOpenChat = openChat)

        LaunchedEffect(shareAwaitingChat?.id) {
          if (shareAwaitingChat != null) commandOpen = false
        }
        shareAwaitingChat?.takeIf { pendingTrust == null && gatewayAddition == null }?.let { share ->
          key(share.id) { ShareChatPickerSheet(viewModel, share) }
        }

        gatewayAddition?.let { request ->
          key(request) { GatewayAdditionDialog(viewModel, request) }
        }

        pendingTrust?.let { prompt ->
          // Gateway certificate trust is modal across the shell so navigation
          // cannot hide a changed TLS identity prompt.
          GatewayTrustDialog(
            prompt = prompt,
            onAccept = { viewModel.acceptGatewayTrustPrompt(prompt, it) },
            onUseSystemTrust = { viewModel.useSystemGatewayTrustPrompt(prompt) },
            onDecline = { viewModel.declineGatewayTrustPrompt(prompt) },
          )
        }
      }
    }
  }
}
