package ai.openclaw.app.ui

import ai.openclaw.app.AppearanceThemeMode
import ai.openclaw.app.GatewayChannelSummary
import ai.openclaw.app.GatewayChannelsSummary
import ai.openclaw.app.GatewayConnectionDisplay
import ai.openclaw.app.GatewayConnectionProblem
import ai.openclaw.app.GatewayNodesDevicesSummary
import ai.openclaw.app.GatewayPendingDeviceSummary
import ai.openclaw.app.applicationNightModeFor
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.gatewayConnectionDisplay
import ai.openclaw.app.normalizeOperatorScopes
import ai.openclaw.app.ui.design.ClawStatus
import android.app.UiModeManager
import androidx.compose.runtime.saveable.SaverScope
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.time.LocalTime
import java.util.Locale

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class ShellScreenLogicTest {
  @Test
  fun localizedUppercaseUsesTheSelectedAppLocale() {
    assertEquals("İLETİŞİM", localizedUppercase("iletişim", languageTag = "tr", fallbackLocale = Locale.US))
  }

  @Test
  fun settingsDisclosureUsesTheLocalizedTitle() {
    assertEquals("Open Nœuds et appareils", settingsRowDisclosureDescription("Nœuds et appareils", opensRoute = true))
    assertEquals("Nœuds et appareils", settingsRowDisclosureDescription("Nœuds et appareils", opensRoute = false))
  }

  @Test
  fun appearanceThemeModeDefaultsToDarkForExistingInstalls() {
    assertEquals(AppearanceThemeMode.Dark, AppearanceThemeMode.fromRawValue(null))
    assertEquals(AppearanceThemeMode.Dark, AppearanceThemeMode.fromRawValue("unknown"))
  }

  @Test
  fun appearanceThemeLabelsFollowSettingsOptionOrder() {
    assertEquals(listOf("System", "Dark", "Light"), AppearanceThemeMode.entries.map(::appearanceThemeSummary))
  }

  @Test
  fun appearanceThemeModeResolvesAgainstSystemPreference() {
    assertFalse(AppearanceThemeMode.System.isDark(systemDark = false))
    assertTrue(AppearanceThemeMode.System.isDark(systemDark = true))
    assertTrue(AppearanceThemeMode.Dark.isDark(systemDark = false))
    assertFalse(AppearanceThemeMode.Light.isDark(systemDark = true))
  }

  @Test
  fun applicationNightModeMapsEachAppearanceThemeMode() {
    assertEquals(UiModeManager.MODE_NIGHT_AUTO, applicationNightModeFor(AppearanceThemeMode.System))
    assertEquals(UiModeManager.MODE_NIGHT_YES, applicationNightModeFor(AppearanceThemeMode.Dark))
    assertEquals(UiModeManager.MODE_NIGHT_NO, applicationNightModeFor(AppearanceThemeMode.Light))
  }

  @Test
  fun deviceSystemDarkUsesDeviceNightModeWhenAppOverridesThemeMode() {
    assertTrue(deviceSystemDark(AppearanceThemeMode.System, appConfigDark = true, deviceNightMode = UiModeManager.MODE_NIGHT_NO))
    assertFalse(deviceSystemDark(AppearanceThemeMode.Dark, appConfigDark = true, deviceNightMode = UiModeManager.MODE_NIGHT_NO))
    assertTrue(deviceSystemDark(AppearanceThemeMode.Light, appConfigDark = false, deviceNightMode = UiModeManager.MODE_NIGHT_YES))
    assertTrue(
      deviceSystemDark(
        AppearanceThemeMode.Light,
        appConfigDark = false,
        deviceNightMode = UiModeManager.MODE_NIGHT_CUSTOM,
        customNightStart = LocalTime.of(22, 0),
        customNightEnd = LocalTime.of(7, 0),
        now = LocalTime.of(23, 30),
      ),
    )
    assertFalse(
      deviceSystemDark(
        AppearanceThemeMode.Dark,
        appConfigDark = true,
        deviceNightMode = UiModeManager.MODE_NIGHT_CUSTOM,
        customNightStart = LocalTime.of(22, 0),
        customNightEnd = LocalTime.of(7, 0),
        now = LocalTime.of(12, 0),
      ),
    )
    assertTrue(deviceSystemDark(AppearanceThemeMode.Dark, appConfigDark = true, deviceNightMode = UiModeManager.MODE_NIGHT_AUTO))
  }

  @Test
  fun settingsRouteOpenedCrossTabReturnsToOriginTab() {
    val nav = ShellNavigation()
    nav.selectTab(Tab.Chat)
    nav.openSettingsRoute(SettingsRoute.Gateway)
    assertEquals(Tab.Settings, nav.activeTab)
    assertEquals(SettingsRoute.Gateway, nav.settingsRoute)

    nav.back()
    assertEquals(Tab.Chat, nav.activeTab)
    assertEquals(SettingsRoute.Home, nav.settingsRoute)

    nav.back()
    assertEquals(Tab.Overview, nav.activeTab)
  }

  @Test
  fun settingsRouteOpenedFromOverviewReturnsToOverview() {
    val nav = ShellNavigation()
    nav.openSettingsRoute(SettingsRoute.Approvals)
    nav.back()
    assertEquals(Tab.Overview, nav.activeTab)
    assertEquals(SettingsRoute.Home, nav.settingsRoute)
  }

  @Test
  fun tabBarSettingsSelectionOpensHomeAndBacksToOverview() {
    val nav = ShellNavigation()
    nav.selectTab(Tab.Chat)
    nav.openSettingsRoute(SettingsRoute.Voice)
    nav.selectTab(Tab.Settings)
    assertEquals(SettingsRoute.Home, nav.settingsRoute)

    nav.back()
    assertEquals(Tab.Overview, nav.activeTab)
  }

  @Test
  fun settingsDetailOpenedFromHomeUnwindsToHomeBeforeLeavingSettings() {
    val nav = ShellNavigation()
    nav.selectTab(Tab.Chat)
    nav.openSettingsRoute(SettingsRoute.Home)
    nav.openNestedSettingsRoute(SettingsRoute.Advanced)
    nav.openNestedSettingsRoute(SettingsRoute.Channels)
    nav.openNestedSettingsRoute(SettingsRoute.Health)
    nav.openNestedSettingsRoute(SettingsRoute.Channels)

    val saved = with(ShellNavigation.Saver) { SaverScope { true }.save(nav) }!!
    val restored = ShellNavigation.Saver.restore(saved)!!
    restored.back()
    assertEquals(SettingsRoute.Advanced, restored.settingsRoute)

    nav.back()
    assertEquals(SettingsRoute.Advanced, nav.settingsRoute)
    nav.back()
    assertEquals(Tab.Settings, nav.activeTab)
    assertEquals(SettingsRoute.Home, nav.settingsRoute)

    nav.back()
    assertEquals(Tab.Chat, nav.activeTab)
  }

  @Test
  fun detailTabsReturnToTheTabThatOpenedThem() {
    val nav = ShellNavigation()
    nav.selectTab(Tab.Chat)
    nav.openDetailTab(Tab.Sessions)
    nav.back()
    assertEquals(Tab.Chat, nav.activeTab)

    nav.selectTab(Tab.Chat)
    nav.openDetailTab(Tab.ProvidersModels)
    nav.back()
    assertEquals(Tab.Chat, nav.activeTab)
  }

  @Test
  fun sessionDashboardRoutePreservesTheOpeningSessionAndReturnsToChat() {
    val nav = ShellNavigation()
    nav.selectTab(Tab.Chat)

    nav.openSessionDashboard("agent:main:phone")

    assertEquals(Tab.Dashboard, nav.activeTab)
    assertEquals("agent:main:phone", nav.dashboardSessionKey)
    nav.back()
    assertEquals(Tab.Chat, nav.activeTab)
  }

  @Test
  fun hostedPageReturnsToTheListOrToTheScreenThatOpenedIt() {
    val nav = ShellNavigation()
    nav.openSettingsRoute(SettingsRoute.CronJobs)
    nav.openDashboardPage(DashboardPage("/automations?job=a=b", "Edit automation"))
    val saved = with(ShellNavigation.Saver) { SaverScope { true }.save(nav) }!!
    val restored = ShellNavigation.Saver.restore(saved)!!
    assertEquals(DashboardPage("/automations?job=a=b", "Edit automation"), restored.dashboardPage)
    restored.back()
    assertEquals(Tab.Settings, restored.activeTab)
    assertEquals(SettingsRoute.CronJobs, restored.settingsRoute)

    nav.selectTab(Tab.Settings)
    nav.openNestedSettingsRoute(SettingsRoute.Advanced)
    nav.openDashboardPages()
    nav.openDashboardPage(DashboardPage("/systems", "Systems"))
    nav.openDetailTab(Tab.Chat)
    val behindChat = ShellNavigation.Saver.restore(with(ShellNavigation.Saver) { SaverScope { true }.save(nav) }!!)!!
    behindChat.back()
    assertEquals(Tab.DashboardPages, behindChat.activeTab)
    assertEquals("/systems", behindChat.dashboardPage?.path)
    behindChat.back()
    assertEquals(Tab.DashboardPages, behindChat.activeTab)
    assertNull(behindChat.dashboardPage)
    behindChat.back()
    assertEquals(Tab.Settings, behindChat.activeTab)
    assertEquals(SettingsRoute.Advanced, behindChat.settingsRoute)
  }

  @Test
  fun chatInfoReopensAfterADetailAndClosesBeforeLeavingTheChat() {
    val nav = ShellNavigation()
    nav.selectTab(Tab.Chat)
    nav.openChatInfo()
    nav.openAutomation("weekly-review", "east")

    val saveAnything = SaverScope { true }
    val restored = ShellNavigation.Saver.restore(with(ShellNavigation.Saver) { saveAnything.save(nav) }!!)!!
    assertEquals("weekly-review", restored.automationJobId)
    assertTrue(restored.automationMatchesGateway("east"))
    assertFalse(restored.automationMatchesGateway("west"))
    assertFalse(restored.automationMatchesGateway(null))
    restored.back()
    assertEquals(null, restored.automationJobId)
    assertEquals(Tab.Chat, restored.activeTab)
    assertTrue(restored.chatInfoOpen)
    restored.back()
    assertEquals(Tab.Chat, restored.activeTab)
    assertFalse(restored.chatInfoOpen)
    restored.back()
    assertEquals(Tab.Overview, restored.activeTab)
  }

  @Test
  fun tabBarSelectionClearsCrossTabReturnOrigin() {
    val nav = ShellNavigation()
    nav.selectTab(Tab.Chat)
    nav.openDetailTab(Tab.Sessions)
    nav.selectTab(Tab.Chat)
    nav.back()
    assertEquals(Tab.Overview, nav.activeTab)
  }

  @Test
  fun backFromAChildSessionReturnsToItsParentThenToTheList() {
    val parent = ChatSessionEntry(key = "agent:main:dashboard:parent", updatedAtMs = 1L)
    val child = ChatSessionEntry(key = "agent:main:subagent:child", updatedAtMs = 2L, parentSessionKey = parent.key)
    val sessions = listOf(parent, child)
    val opened = ShellNavigation()
    opened.openDetailTab(Tab.Sessions)
    opened.openSession(child, sessions, "gateway-a")
    val saveAnything = SaverScope { true }
    val nav = ShellNavigation.Saver.restore(with(ShellNavigation.Saver) { saveAnything.save(opened) }!!)!!

    assertNull("A child from another Gateway has no parent here", opened.returnToParent(child.key, sessions, "gateway-b"))
    assertEquals(parent, nav.returnToParent(child.key, sessions, "gateway-a"))
    assertNull(nav.returnToParent(parent.key, sessions, "gateway-a"))
    nav.back()
    assertEquals(Tab.Sessions, nav.activeTab)
  }

  @Test
  fun shellNavigationSaverRoundTripsCrossTabState() {
    val nav = ShellNavigation()
    nav.selectTab(Tab.Chat)
    nav.openSettingsRoute(SettingsRoute.Gateway)

    val saveAnything = SaverScope { true }
    val saved = with(ShellNavigation.Saver) { saveAnything.save(nav) }!!
    val restored = ShellNavigation.Saver.restore(saved)!!

    assertEquals(Tab.Settings, restored.activeTab)
    assertEquals(SettingsRoute.Gateway, restored.settingsRoute)
    restored.back()
    assertEquals(Tab.Chat, restored.activeTab)
  }

  @Test
  fun shellNavigationSaverRestoresLegacyVoiceDestinationsToChat() {
    val activeVoice = ShellNavigation.Saver.restore(listOf("Voice", "Home", "", "false", "main"))!!
    assertEquals(Tab.Chat, activeVoice.activeTab)

    val returnToVoice = ShellNavigation.Saver.restore(listOf("Settings", "Gateway", "Voice", "false", "main"))!!
    returnToVoice.back()
    assertEquals(Tab.Chat, returnToVoice.activeTab)

    val saveAnything = SaverScope { true }
    val saved = with(ShellNavigation.Saver) { saveAnything.save(returnToVoice) }!!
    assertEquals(listOf("Chat", "Home", "", "", "main"), saved)
  }

  @Test
  fun operatorScopesNormalizeForStableAdminChecks() {
    assertEquals(
      listOf("operator.admin", "operator.read", "operator.write"),
      normalizeOperatorScopes(
        listOf(" operator.write ", "operator.admin", "", "operator.write", "operator.read"),
      ),
    )
  }

  @Test
  fun overviewShowsTheThreeNewestConversationsWithoutHomeAutomationOrHiddenOnes() {
    val sessions =
      listOf(
        ChatSessionEntry(key = "telegram", updatedAtMs = 1, lastActivityAt = 100),
        ChatSessionEntry(key = "work", updatedAtMs = 50, lastActivityAt = 20),
        ChatSessionEntry(key = "b", updatedAtMs = 10),
        ChatSessionEntry(key = "a", updatedAtMs = 10),
        ChatSessionEntry(key = "agent:main:main", updatedAtMs = 200),
        ChatSessionEntry(key = "agent:main:cron:job", updatedAtMs = 201),
        ChatSessionEntry(key = "system", updatedAtMs = 202, createdActorType = "system"),
        ChatSessionEntry(key = "archived", updatedAtMs = 203, archived = true),
        ChatSessionEntry(key = "snoozed", updatedAtMs = 204, snoozedUntil = Long.MAX_VALUE),
        ChatSessionEntry(key = "agent:main:dashboard:chat:active-memory:0123456789ab", updatedAtMs = 205),
      )

    assertEquals(listOf("telegram", "work", "a"), overviewRecentSessions(sessions).map { it.key })
  }

  @Test
  fun overviewGatewayLinksPointOutWhatNeedsAttention() {
    fun links(
      nodes: GatewayNodesDevicesSummary = emptyNodesDevices(),
      approvals: Int = 0,
      channelError: String? = null,
      providersMissing: Boolean = false,
    ) = overviewGatewayLinks(
      nodes = nodes,
      pendingApprovals = approvals,
      channels =
        GatewayChannelsSummary(
          channels = listOf(GatewayChannelSummary("telegram", "Telegram", accountCount = 1, enabled = true, configured = true, linked = true, running = true, connected = true, error = channelError)),
        ),
      providersMissing = providersMissing,
    ).map { it.value to it.status }

    assertEquals(listOf("0 online" to ClawStatus.Neutral, "0" to ClawStatus.Neutral, null to ClawStatus.Neutral, null to ClawStatus.Neutral), links())
    val pendingDevice = GatewayPendingDeviceSummary("request", "device", displayName = "Phone", remoteIp = null, roles = emptyList(), scopes = emptyList(), requestedAtMs = null, repair = false)
    assertEquals(
      listOf("Needs review" to ClawStatus.Warning, "2 pending" to ClawStatus.Neutral, "Needs attention" to ClawStatus.Warning, "None ready" to ClawStatus.Warning),
      links(emptyNodesDevices().copy(pendingDevices = listOf(pendingDevice)), approvals = 2, channelError = "offline", providersMissing = true),
    )
  }

  @Test
  fun onlyMissingAccessWithholdsRetry() {
    fun offline(problem: GatewayConnectionProblem?) = GatewayConnectionDisplay(isConnected = false, statusText = "Offline", problem = problem)

    assertTrue(gatewayDeniesAccess(offline(authProblem("AUTH_UNAUTHORIZED"))))
    assertFalse(gatewayDeniesAccess(offline(authProblem("NETWORK_UNREACHABLE"))))
    assertFalse(gatewayDeniesAccess(offline(null)))
  }

  @Test
  fun overviewRecentSessionsDeduplicateByNewestEntry() {
    val sessions =
      overviewRecentSessions(
        listOf(
          ChatSessionEntry(key = "work", displayName = "Stale", updatedAtMs = 10, lastActivityAt = 10),
          ChatSessionEntry(key = "notes", displayName = "Notes", updatedAtMs = 2),
          ChatSessionEntry(key = "work", displayName = "Fresh", updatedAtMs = 3, lastActivityAt = 30),
        ),
      )

    assertEquals(listOf("work", "notes"), sessions.map { session -> session.key })
    assertEquals("Fresh", sessions.first().displayName)
  }

  @Test
  fun overviewRecentSessionsLeaveChildSessionsUnderTheirParent() {
    val recallKey = "agent:main:dashboard:parent:active-memory:0123456789ab"
    val sessions =
      listOf(
        ChatSessionEntry(key = "agent:main:dashboard:parent", updatedAtMs = 1),
        ChatSessionEntry(key = "agent:main:subagent:child", updatedAtMs = 3, parentSessionKey = "agent:main:dashboard:parent"),
        ChatSessionEntry(key = "agent:main:subagent:orphan", updatedAtMs = 2, parentSessionKey = "agent:main:dashboard:unloaded"),
        ChatSessionEntry(key = "agent:main:main", updatedAtMs = 0),
        ChatSessionEntry(key = "agent:main:dashboard:home-child", updatedAtMs = 4, parentSessionKey = "agent:main:main"),
        ChatSessionEntry(key = recallKey, updatedAtMs = 100),
        ChatSessionEntry(
          key = "agent:main:dashboard:fork",
          updatedAtMs = 1,
          parentSessionKey = recallKey,
          createdVia = "operator",
          spawnDepth = 0,
          forkedFromParent = true,
        ),
        ChatSessionEntry(key = "agent:main:subagent:fork-child", updatedAtMs = 6, parentSessionKey = "agent:main:dashboard:fork"),
      )

    assertEquals(
      listOf("agent:main:dashboard:fork", "agent:main:dashboard:home-child", "agent:main:dashboard:parent"),
      overviewRecentSessions(sessions).map { session -> session.key },
    )
  }

  @Test
  fun overviewRecentSessionsRankAParentByItsNewestChild() {
    val sessions =
      listOf(
        ChatSessionEntry(key = "agent:main:dashboard:old-parent", updatedAtMs = 1),
        ChatSessionEntry(key = "agent:main:subagent:fresh-child", updatedAtMs = 100, parentSessionKey = "agent:main:dashboard:old-parent"),
      ) + (1..3).map { ChatSessionEntry(key = "agent:main:dashboard:newer-$it", updatedAtMs = 50L + it) }

    assertEquals("agent:main:dashboard:old-parent", overviewRecentSessions(sessions).first().key)
  }

  @Test
  fun channelsSummaryTextUsesDistinctIssuePluralization() {
    fun channel(
      id: String,
      error: String?,
    ) = GatewayChannelSummary(
      id = id,
      label = id,
      accountCount = 1,
      enabled = true,
      configured = true,
      linked = true,
      running = error == null,
      connected = error == null,
      error = error,
    )

    assertEquals(
      "1 issue",
      channelsSummaryText(GatewayChannelsSummary(channels = listOf(channel("one", "offline")))),
    )
    assertEquals(
      "2 issues",
      channelsSummaryText(
        GatewayChannelsSummary(
          channels = listOf(channel("one", "offline"), channel("two", "unauthorized")),
        ),
      ),
    )
  }

  @Test
  fun sessionSourceLabelDerivesCompactSourceFromRealSessionKey() {
    assertEquals("Telegram", sessionSourceLabel("telegram:8227096397"))
    assertEquals("Discord", sessionSourceLabel("discord:1465779285020381361#daily-inf"))
    assertEquals("Cron", sessionSourceLabel("Cron: nightly-reflection"))
    assertEquals("Telegram", sessionSourceLabel("agent:main:telegram:direct:584667058"))
    assertEquals("Discord", sessionSourceLabel("agent:main:discord:channel:1001"))
    assertEquals("Slack", sessionSourceLabel("agent:main:slack:channel:C123"))
    assertEquals("OpenClaw", sessionSourceLabel("agent:main:node-android"))
    assertEquals("OpenClaw", sessionSourceLabel("agent:main:main"))
    assertEquals("OpenClaw", sessionSourceLabel("Daily standup"))
  }

  @Test
  fun sessionSourceLabelUsesGatewayChannelLabelsForFutureSources() {
    val channels =
      GatewayChannelsSummary(
        channels =
          listOf(
            GatewayChannelSummary(
              id = "matrix",
              label = "Matrix",
              accountCount = 1,
              enabled = true,
              configured = true,
              linked = true,
              running = true,
              connected = true,
              error = null,
            ),
          ),
      )

    assertEquals("Matrix", sessionSourceLabel("agent:main:matrix:room:abc", channels))
  }

  @Test
  fun gatewaySummaryUsesStructuredProblemForCurrentAuthFailure() {
    assertEquals(
      "Gateway token needed",
      gatewaySummary(
        "Gateway error: unauthorized: gateway token missing",
        isConnected = false,
        gatewayConnectionProblem = authProblem("AUTH_TOKEN_MISSING"),
      ),
    )
    assertEquals(
      "Device identity required",
      gatewaySummary(
        "Gateway error: device identity required",
        isConnected = false,
        gatewayConnectionProblem = authProblem("DEVICE_IDENTITY_REQUIRED"),
      ),
    )
  }

  @Test
  fun gatewaySummaryFallsBackToGenericAuthLabelWithoutAKnownReason() {
    assertEquals("Authentication needed", gatewaySummary("auth failed", isConnected = false, gatewayConnectionProblem = null))
    assertEquals("Authentication needed", gatewaySummary("auth failed", isConnected = false, gatewayConnectionProblem = authProblem("SOME_UNMAPPED_CODE")))
  }

  @Test
  fun gatewaySummaryPreservesNodeFailureWhileOperatorStaysConnected() {
    val display =
      gatewayConnectionDisplay(
        operatorConnected = true,
        nodeConnected = false,
        operatorStatusText = "Connected",
        nodeStatusText = "Gateway error: pairing required",
        operatorProblem = null,
        nodeProblem = authProblem("PAIRING_REQUIRED"),
      )

    assertEquals("Connected (node offline)", gatewaySummary(display))
  }

  @Test
  fun gatewaySummaryLeavesUnrelatedStatesUnaffectedByConnectionProblem() {
    val problem = authProblem("AUTH_TOKEN_MISSING")
    assertEquals("Online and ready", gatewaySummary("auth failed", isConnected = true, gatewayConnectionProblem = authProblem("AUTH_TOKEN_MISSING")))
    assertEquals("Connecting...", gatewaySummary("Reconnecting", isConnected = false, gatewayConnectionProblem = problem))
    assertEquals("Waiting for pairing", gatewaySummary("Pairing in progress", isConnected = false, gatewayConnectionProblem = problem))
    assertEquals("Certificate review needed", gatewaySummary("TLS handshake failed", isConnected = false, gatewayConnectionProblem = problem))
  }

  @Test
  fun gatewaySummaryUsesAtomicRetryDisplayAfterAuthFailure() {
    val retrying =
      GatewayConnectionDisplay(
        isConnected = false,
        statusText = "Reconnecting…",
        problem = null,
      )

    assertEquals("Connecting...", gatewaySummary(retrying))
  }

  private fun emptyNodesDevices(): GatewayNodesDevicesSummary = GatewayNodesDevicesSummary(nodes = emptyList(), pendingDevices = emptyList(), pairedDevices = emptyList())

  private fun authProblem(code: String): GatewayConnectionProblem =
    GatewayConnectionProblem(
      code = code,
      message = "Authentication failed.",
      reason = null,
      requestId = null,
      recommendedNextStep = null,
      pauseReconnect = false,
      retryable = false,
    )
}
