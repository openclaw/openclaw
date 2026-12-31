package ai.openclaw.app.ui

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
  dashboardPage: DashboardPage? = null,
  dashboardPageFromIndex: Boolean = false,
  dashboardPagesReturnTab: Tab? = null,
) {
  var activeTab by mutableStateOf(activeTab)
    private set
  var settingsRoute by mutableStateOf(settingsRoute)
    private set
  var dashboardSessionKey by mutableStateOf(dashboardSessionKey)
    private set

  /** The hosted page on [Tab.DashboardPages], or null for the list of pages. */
  var dashboardPage by mutableStateOf(dashboardPage)
    private set
  private var dashboardPageFromIndex by mutableStateOf(dashboardPageFromIndex)

  // Single-slot origin: Back from a cross-tab detail (settings route, Sessions,
  // Providers) returns to the tab that opened it; deeper history intentionally
  // collapses to Overview so the shell never accumulates a navigation stack.
  private var returnTab by mutableStateOf(returnTab)

  /** Where Back leaves [Tab.DashboardPages], kept while a detail opened from a page is visible. */
  private var dashboardPagesReturnTab by mutableStateOf(dashboardPagesReturnTab)

  // Distinguishes a detail reached from the Settings Home list (Back unwinds to
  // Home) from one opened cross-tab (Back leaves the Settings tab entirely).
  private var settingsRouteFromHome by mutableStateOf(settingsRouteFromHome)

  /** Tab-bar-style switch: Back from the selected tab returns to Overview. */
  fun selectTab(tab: Tab) {
    if (tab == Tab.Settings) settingsRoute = SettingsRoute.Home
    settingsRouteFromHome = false
    dashboardPage = null
    returnTab = null
    activeTab = tab
  }

  /** Opens a settings route from another tab, remembering the origin for Back. */
  fun openSettingsRoute(route: SettingsRoute) {
    settingsRoute = route
    settingsRouteFromHome = false
    openDetailTab(Tab.Settings)
  }

  /** Opens a settings route from the Settings Home list; Back returns to Home. */
  fun openSettingsRouteFromHome(route: SettingsRoute) {
    settingsRoute = route
    settingsRouteFromHome = true
  }

  /** Opens a detail tab (Sessions, Providers) from another tab, remembering the origin for Back. */
  fun openDetailTab(tab: Tab) {
    if (activeTab != tab) {
      if (activeTab == Tab.DashboardPages) dashboardPagesReturnTab = returnTab
      returnTab = activeTab
    }
    activeTab = tab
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

  /** Unwinds one Back step: settings detail to Home or origin, otherwise tab to origin or Overview. */
  fun back() {
    if (activeTab == Tab.Settings && settingsRoute != SettingsRoute.Home) {
      settingsRoute = SettingsRoute.Home
      if (settingsRouteFromHome) {
        settingsRouteFromHome = false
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
            nav.settingsRouteFromHome.toString(),
            nav.dashboardSessionKey,
            nav.dashboardPage?.let { "dashboardPage=${it.path}" },
            nav.dashboardPage?.let { "dashboardPageTitle=${it.title}" },
            "dashboardPageFromIndex".takeIf { nav.dashboardPageFromIndex },
            nav.dashboardPagesReturnTab?.let { "dashboardPagesReturn=${it.name}" },
          )
        },
        restore = { saved ->
          ShellNavigation(
            activeTab = restoreTab(saved[0]),
            settingsRoute = SettingsRoute.valueOf(saved[1]),
            returnTab = saved[2].takeIf { it.isNotEmpty() }?.let(::restoreTab),
            settingsRouteFromHome = saved[3].toBoolean(),
            dashboardSessionKey = saved.getOrNull(4) ?: "main",
            dashboardPage = saved.named("dashboardPage")?.let { DashboardPage(it, saved.named("dashboardPageTitle").orEmpty()) },
            dashboardPageFromIndex = "dashboardPageFromIndex" in saved.drop(5),
            dashboardPagesReturnTab = saved.named("dashboardPagesReturn")?.let(::restoreTab),
          )
        },
      )
  }
}
