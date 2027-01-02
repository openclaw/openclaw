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
  settingsParents: List<SettingsRoute> = emptyList(),
  dashboardSessionKey: String = "main",
  dashboardPage: DashboardPage? = null,
  dashboardPageFromIndex: Boolean = false,
  dashboardPagesReturnTab: Tab? = null,
  sessionFilter: SessionFilter = SessionFilter.Recent,
  sessionBoard: Boolean = false,
  childChat: OpenedChild? = null,
  chatInfoOpen: Boolean = false,
  automationJobId: String? = null,
  automationGatewayId: String? = null,
  automationFromList: Boolean = false,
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

  /** The hosted page on [Tab.DashboardPages], or null for the list of pages. */
  var dashboardPage by mutableStateOf(dashboardPage)
    private set
  private var dashboardPageFromIndex by mutableStateOf(dashboardPageFromIndex)

  /** Chat info covers the Chat tab, so it stays open behind a detail opened from it. */
  var chatInfoOpen by mutableStateOf(chatInfoOpen)
    private set
  var automationJobId by mutableStateOf(automationJobId)
    private set
  private var automationGatewayId by mutableStateOf(automationGatewayId)

  // Back from an automation opened in the list returns to the list, not to the shell origin.
  private var automationFromList by mutableStateOf(automationFromList)

  // Single-slot origin: Back from a cross-tab detail (settings route, Sessions,
  // Providers) returns to the tab that opened it; deeper history intentionally
  // collapses to Overview so the shell never accumulates a navigation stack.
  private var returnTab by mutableStateOf(returnTab)

  /** Where Back leaves [Tab.DashboardPages], kept while a detail opened from a page is visible. */
  private var dashboardPagesReturnTab by mutableStateOf(dashboardPagesReturnTab)

  // Settings pages that led to the visible one, oldest first. Empty for a page opened
  // cross-tab, so Back leaves Settings instead of showing a page the person never opened.
  private var settingsParents by mutableStateOf(settingsParents)

  /** Tab-bar-style switch: Back from the selected tab returns to Overview. */
  fun selectTab(tab: Tab) {
    if (tab == Tab.Settings) settingsRoute = SettingsRoute.Home
    if (tab == Tab.Sessions) {
      sessionFilter = SessionFilter.Recent
      sessionBoard = false
    }
    childChat = null
    settingsParents = emptyList()
    dashboardPage = null
    clearAutomation()
    returnTab = null
    chatInfoOpen = false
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
    clearAutomation()
    settingsRoute = route
    settingsParents = emptyList()
    openDetailTab(Tab.Settings)
  }

  /** Opens a settings route from the visible Settings page; Back returns to that page. A page already behind this one is returned to. */
  fun openNestedSettingsRoute(route: SettingsRoute) {
    if (route == settingsRoute && automationJobId == null) return
    clearAutomation()
    if (route == settingsRoute) return
    val opened = settingsParents.indexOf(route)
    settingsParents = if (opened >= 0) settingsParents.take(opened) else settingsParents + settingsRoute
    settingsRoute = route
  }

  /** Opens one automation from anywhere in the app; Back returns to the origin. */
  fun openAutomation(
    jobId: String,
    gatewayId: String?,
  ) {
    if (gatewayId == null) return
    openSettingsRoute(SettingsRoute.CronJobs)
    automationGatewayId = gatewayId
    automationJobId = jobId
  }

  fun automationMatchesGateway(gatewayId: String?): Boolean = automationJobId == null || automationFromList || (gatewayId != null && automationGatewayId == gatewayId)

  /** Opens one automation from the Automations list; Back returns to the list. */
  fun openAutomationFromList(jobId: String) {
    automationJobId = jobId
    automationFromList = true
  }

  private fun clearAutomation() {
    automationGatewayId = null
    automationJobId = null
    automationFromList = false
  }

  /** Opens a detail tab (Sessions, Providers) from another tab, remembering the origin for Back. */
  fun openDetailTab(tab: Tab) {
    if (activeTab != tab) {
      if (activeTab == Tab.DashboardPages) dashboardPagesReturnTab = returnTab
      returnTab = activeTab
    }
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

  fun openDashboardPages() {
    dashboardPage = null
    openDetailTab(Tab.DashboardPages)
  }

  /** Back returns to the list when the page was chosen there, otherwise to the tab that opened it. */
  fun openDashboardPage(page: DashboardPage) {
    dashboardPageFromIndex = activeTab == Tab.DashboardPages && (dashboardPage == null || dashboardPageFromIndex)
    dashboardPage = page
    openDetailTab(Tab.DashboardPages)
  }

  /** Unwinds one Back step: Chat info to its chat, settings page to the page that opened it, otherwise tab to origin or Overview. */
  fun back() {
    if (activeTab == Tab.Chat && chatInfoOpen) {
      chatInfoOpen = false
      return
    }
    if (activeTab == Tab.Settings && automationJobId != null) {
      val returnToList = automationFromList
      clearAutomation()
      if (returnToList) return
    }
    if (activeTab == Tab.Settings && settingsRoute != SettingsRoute.Home) {
      val parent = settingsParents.lastOrNull()
      settingsRoute = parent ?: SettingsRoute.Home
      if (parent != null) {
        settingsParents = settingsParents.dropLast(1)
        return
      }
    }
    if (activeTab == Tab.DashboardPages && dashboardPage != null) {
      dashboardPage = null
      if (dashboardPageFromIndex) return
    }
    if (activeTab == Tab.Dashboard) dashboardSessionKey = "main"
    activeTab = returnTab ?: Tab.Overview
    returnTab = dashboardPagesReturnTab.takeIf { activeTab == Tab.DashboardPages }
    dashboardPagesReturnTab = null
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
            nav.settingsParents.joinToString(",") { it.name },
            nav.dashboardSessionKey,
            nav.dashboardPage?.let { "dashboardPage=${it.path}" },
            nav.dashboardPage?.let { "dashboardPageTitle=${it.title}" },
            "dashboardPageFromIndex".takeIf { nav.dashboardPageFromIndex },
            nav.dashboardPagesReturnTab?.let { "dashboardPagesReturn=${it.name}" },
            "sessions=${nav.sessionFilter.name}".takeIf { nav.sessionFilter != SessionFilter.Recent },
            "board=true".takeIf { nav.sessionBoard },
            nav.childChat?.let { "child=${it.key}" },
            nav.childChat?.gatewayId?.let { "childGateway=$it" },
            "chatInfo=true".takeIf { nav.chatInfoOpen },
            nav.automationJobId?.let { "automation=$it" },
            nav.automationGatewayId?.let { "automationGateway=$it" },
            "automationList=true".takeIf { nav.automationFromList },
          )
        },
        restore = { saved ->
          ShellNavigation(
            activeTab = restoreTab(saved[0]),
            settingsRoute = SettingsRoute.valueOf(saved[1]),
            returnTab = saved[2].takeIf { it.isNotEmpty() }?.let(::restoreTab),
            // Earlier versions saved only whether the page was opened from Settings Home.
            settingsParents = if (saved[3] == "true") listOf(SettingsRoute.Home) else saved[3].split(",").mapNotNull { name -> SettingsRoute.entries.firstOrNull { it.name == name } },
            dashboardSessionKey = saved.getOrNull(4) ?: "main",
            dashboardPage = saved.named("dashboardPage")?.let { DashboardPage(it, saved.named("dashboardPageTitle").orEmpty()) },
            dashboardPageFromIndex = "dashboardPageFromIndex" in saved.drop(5),
            dashboardPagesReturnTab = saved.named("dashboardPagesReturn")?.let(::restoreTab),
            sessionFilter = saved.named("sessions")?.let { name -> SessionFilter.entries.firstOrNull { it.name == name } } ?: SessionFilter.Recent,
            sessionBoard = saved.named("board") == "true",
            childChat = saved.named("child")?.let { OpenedChild(saved.named("childGateway"), it) },
            chatInfoOpen = saved.named("chatInfo") == "true",
            automationJobId = saved.named("automation"),
            automationGatewayId = saved.named("automationGateway"),
            automationFromList = "automationList=true" in saved.drop(5),
          )
        },
      )
  }
}

internal data class OpenedChild(
  val gatewayId: String?,
  val key: String,
)
