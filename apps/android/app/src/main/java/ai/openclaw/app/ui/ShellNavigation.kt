package ai.openclaw.app.ui

import ai.openclaw.app.chat.ChatSessionEntry
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.setValue

/**
 * Shell navigation state: the visible tab, the open settings route, and where Back
 * returns after a cross-tab detail open. All tab/route transitions go through this
 * class so Back semantics stay consistent across every entry point.
 */
internal class ShellNavigation(
  activeTab: Tab = Tab.Overview,
  settingsRoute: SettingsRoute = SettingsRoute.Home,
  returnTab: Tab? = null,
  settingsRouteFromHome: Boolean = false,
  dashboardSessionKey: String = "main",
  sessionFilter: SessionFilter = SessionFilter.Recent,
  sessionBoard: Boolean = false,
  childChat: OpenedChild? = null,
  chatInfoOpen: Boolean = false,
  automationJobId: String? = null,
) {
  var activeTab by mutableStateOf(activeTab)
    private set
  var settingsRoute by mutableStateOf(settingsRoute)
    private set
  var dashboardSessionKey by mutableStateOf(dashboardSessionKey)
    private set
  var sessionFilter by mutableStateOf(sessionFilter)
  var sessionBoard by mutableStateOf(sessionBoard)
  private var childChat by mutableStateOf(childChat)

  /** Chat info covers the Chat tab, so it stays open behind a detail opened from it. */
  var chatInfoOpen by mutableStateOf(chatInfoOpen)
    private set
  var automationJobId by mutableStateOf(automationJobId)
    private set

  // Single-slot origin: Back from a cross-tab detail (settings route, Sessions,
  // Providers) returns to the tab that opened it; deeper history intentionally
  // collapses to Overview so the shell never accumulates a navigation stack.
  private var returnTab by mutableStateOf(returnTab)

  // Distinguishes a detail reached from the Settings Home list (Back unwinds to
  // Home) from one opened cross-tab (Back leaves the Settings tab entirely).
  private var settingsRouteFromHome by mutableStateOf(settingsRouteFromHome)

  /** Tab-bar-style switch: Back from the selected tab returns to Overview. */
  fun selectTab(tab: Tab) {
    if (tab == Tab.Settings) settingsRoute = SettingsRoute.Home
    if (tab == Tab.Sessions) {
      sessionFilter = SessionFilter.Recent
      sessionBoard = false
    }
    childChat = null
    settingsRouteFromHome = false
    returnTab = null
    chatInfoOpen = false
    automationJobId = null
    activeTab = tab
  }

  fun openChatInfo() {
    chatInfoOpen = activeTab == Tab.Chat
  }

  fun closeChatInfo() {
    chatInfoOpen = false
  }

  /** Opens a settings route from another tab, remembering the origin for Back. */
  fun openSettingsRoute(route: SettingsRoute) {
    automationJobId = null
    settingsRoute = route
    settingsRouteFromHome = false
    openDetailTab(Tab.Settings)
  }

  /** Opens one automation from anywhere in the app; Back returns to the origin. */
  fun openAutomation(jobId: String) {
    openSettingsRoute(SettingsRoute.CronJobs)
    automationJobId = jobId
  }

  /** Opens a settings route from the Settings Home list; Back returns to Home. */
  fun openSettingsRouteFromHome(route: SettingsRoute) {
    settingsRoute = route
    settingsRouteFromHome = true
  }

  /** Opens a detail tab (Sessions, Providers) from another tab, remembering the origin for Back. */
  fun openDetailTab(tab: Tab) {
    if (activeTab != tab) returnTab = activeTab
    activeTab = tab
  }

  fun openSessions(filter: SessionFilter) {
    sessionFilter = filter
    sessionBoard = false
    openDetailTab(Tab.Sessions)
  }

  fun openSession(
    session: ChatSessionEntry,
    sessions: List<ChatSessionEntry>,
    gatewayId: String?,
  ) {
    if (activeTab == Tab.Sessions) openDetailTab(Tab.Chat) else selectTab(Tab.Chat)
    childChat = OpenedChild(gatewayId, session.key).takeIf { session.key in navigationParentLinks(sessions) }
  }

  fun returnToParent(
    sessionKey: String,
    sessions: List<ChatSessionEntry>,
    gatewayId: String?,
  ): ChatSessionEntry? {
    if (activeTab != Tab.Chat || childChat != OpenedChild(gatewayId, sessionKey)) return null
    val links = navigationParentLinks(sessions)
    val parent = sessions.firstOrNull { it.key == links[sessionKey] }
    childChat = parent?.let { OpenedChild(gatewayId, it.key) }?.takeIf { it.key in links }
    return parent
  }

  /** Opens the web dashboard for the chat session that initiated navigation. */
  fun openSessionDashboard(sessionKey: String) {
    dashboardSessionKey = sessionKey
    openDetailTab(Tab.Dashboard)
  }

  /** Unwinds one Back step: Chat info to its chat, settings detail to Home or origin, otherwise tab to origin or Overview. */
  fun back() {
    if (activeTab == Tab.Chat && chatInfoOpen) {
      chatInfoOpen = false
      return
    }
    if (activeTab == Tab.Settings) automationJobId = null
    if (activeTab == Tab.Settings && settingsRoute != SettingsRoute.Home) {
      settingsRoute = SettingsRoute.Home
      if (settingsRouteFromHome) {
        settingsRouteFromHome = false
        return
      }
    }
    if (activeTab == Tab.Dashboard) dashboardSessionKey = "main"
    activeTab = returnTab ?: Tab.Overview
    returnTab = null
  }

  companion object {
    // Android may restore a saved Voice destination from before voice moved into
    // Chat. Normalize it here so runtime navigation only contains live screens.
    private fun restoreTab(name: String): Tab = if (name == "Voice") Tab.Chat else Tab.valueOf(name)

    private fun List<String>.named(field: String): String? = drop(5).firstOrNull { it.startsWith("$field=") }?.substringAfter('=')

    /** Persists shell navigation across process death for rememberSaveable. */
    val Saver =
      listSaver<ShellNavigation, String>(
        save = { nav ->
          listOfNotNull(
            nav.activeTab.name,
            nav.settingsRoute.name,
            nav.returnTab?.name.orEmpty(),
            nav.settingsRouteFromHome.toString(),
            nav.dashboardSessionKey,
            "sessions=${nav.sessionFilter.name}".takeIf { nav.sessionFilter != SessionFilter.Recent },
            "board=true".takeIf { nav.sessionBoard },
            nav.childChat?.let { "child=${it.key}" },
            nav.childChat?.gatewayId?.let { "childGateway=$it" },
            "chatInfo=true".takeIf { nav.chatInfoOpen },
            nav.automationJobId?.let { "automation=$it" },
          )
        },
        restore = { saved ->
          ShellNavigation(
            activeTab = restoreTab(saved[0]),
            settingsRoute = SettingsRoute.valueOf(saved[1]),
            returnTab = saved[2].takeIf { it.isNotEmpty() }?.let(::restoreTab),
            settingsRouteFromHome = saved[3].toBoolean(),
            dashboardSessionKey = saved.getOrNull(4) ?: "main",
            sessionFilter = saved.named("sessions")?.let { name -> SessionFilter.entries.firstOrNull { it.name == name } } ?: SessionFilter.Recent,
            sessionBoard = saved.named("board") == "true",
            childChat = saved.named("child")?.let { OpenedChild(saved.named("childGateway"), it) },
            chatInfoOpen = saved.named("chatInfo") == "true",
            automationJobId = saved.named("automation"),
          )
        },
      )
  }
}

internal data class OpenedChild(
  val gatewayId: String?,
  val key: String,
)
