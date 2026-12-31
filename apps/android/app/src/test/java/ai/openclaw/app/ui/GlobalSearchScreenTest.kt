package ai.openclaw.app.ui

import ai.openclaw.app.AndroidScreenshotScene
import ai.openclaw.app.HomeDestination
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NodeApp
import ai.openclaw.app.NodeRuntime
import ai.openclaw.app.NodeRuntimeMode
import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.bindNodeRuntimeTestFixture
import ai.openclaw.app.chat.ChatController
import ai.openclaw.app.closeNodeRuntimeTestFixture
import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.gateway.GatewayRegistryEntry
import ai.openclaw.app.gateway.GatewayRegistryEntryKind
import ai.openclaw.app.i18n.nativeString
import android.content.Context
import androidx.activity.OnBackPressedDispatcher
import androidx.activity.compose.LocalOnBackPressedDispatcherOwner
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.DeviceConfigurationOverride
import androidx.compose.ui.test.FontScale
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.dp
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.util.ReflectionHelpers
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w360dp-h800dp-420dpi")
class GlobalSearchScreenTest {
  @get:Rule
  val composeRule = createComposeRule()

  @Test
  fun appearanceSearchFromOverviewReturnsToOverview() = verifyAppearanceSearch(HomeDestination.Connect)

  @Test
  fun appearanceSearchFromSettingsReturnsToSettingsHome() = verifyAppearanceSearch(HomeDestination.Settings)

  @Test
  fun workspacePageRemainsReachableThroughPagesMenuAndSearchWithBackToOrigin() {
    val page = nativeString("Usage")
    val pageDescription = nativeString("Provider limits and quota health.")
    withShell(HomeDestination.Connect) { backDispatcher, assertRuntimeUnchanged ->
      composeRule.onNodeWithTag("sidebar-open-overview").performClick()
      composeRule.onNodeWithText(nativeString("More")).performClick()
      composeRule.onNode(hasText(page) and hasAnyAncestor(hasTestTag("sidebar-pages-sheet"))).performScrollTo().performClick()
      composeRule.onNodeWithText(pageDescription).assertIsDisplayed()
      assertRuntimeUnchanged()
      composeRule.runOnIdle { backDispatcher.onBackPressed() }
      composeRule.onNodeWithTag("sidebar-open-overview").assertIsDisplayed()

      composeRule.onNode(hasContentDescription(nativeString("Search")) and outsideDrawer).performClick()
      composeRule.onNode(hasSetTextAction()).performTextReplacement(page)
      val searchResults = hasTestTag("search-results")
      composeRule
        .onNode(hasText(page) and hasClickAction() and hasAnyAncestor(searchResults))
        .performClick()
      composeRule.onNodeWithText(pageDescription).assertIsDisplayed()
      composeRule.onNodeWithContentDescription(nativeString("Back")).performClick()
      composeRule.onNodeWithTag("sidebar-open-overview").assertIsDisplayed()
      assertRuntimeUnchanged()
    }
  }

  @Test
  @Config(qualifiers = "w1000dp-h800dp-mdpi")
  fun wideSearchLeavesTheDrawerUsable() =
    withShell(HomeDestination.Connect) { _, _ ->
      val drawer = hasAnyAncestor(hasTestTag("sidebar-permanent"))
      composeRule.onNode(hasContentDescription(nativeString("Search")) and drawer).performClick()
      composeRule.onNodeWithTag("search-results").assertIsDisplayed()
      composeRule.onNode(hasText(nativeString("Usage")) and drawer).performClick()
      composeRule.onNodeWithTag("search-results").assertDoesNotExist()
      composeRule.onNodeWithText(nativeString("Provider limits and quota health.")).assertIsDisplayed()
    }

  @Test
  fun pageSearchFindsAvailablePagesByNameOrCategory() {
    assertTrue(searchPages("", desktopObserveAvailable = true).isEmpty())
    val workspace = searchPages(nativeString("Workspace").uppercase(), desktopObserveAvailable = false)
    assertTrue(SearchPage.Settings(SettingsRoute.CronJobs) in workspace)
    assertFalse(SearchPage.Settings(SettingsRoute.ProvidersModels) in workspace)
    assertEquals(listOf(SearchPage.Destination(SidebarDestination.Files)), searchPages(nativeString("Files"), desktopObserveAvailable = false))
    val desktop = nativeString("Desktop")
    assertTrue(searchPages(desktop, desktopObserveAvailable = false).isEmpty())
    assertEquals(listOf(SearchPage.Settings(SettingsRoute.Desktop)), searchPages(desktop, desktopObserveAvailable = true))
    assertTrue(searchPages(nativeString("Sign Out"), desktopObserveAvailable = true).isEmpty())
  }

  @Test
  @GraphicsMode(GraphicsMode.Mode.NATIVE)
  @Config(qualifiers = "fr-w320dp-h800dp-420dpi")
  fun settingsRowsKeepLocalizedTitlesAndStatusesReadable() {
    val fontScale = mutableStateOf(1f)
    val title = nativeString("Providers & Models")
    val value = nativeString("Connect to manage providers")
    assertTrue(title.startsWith("Fournisseurs"))
    withShell(HomeDestination.Settings, Modifier.width(320.dp), { fontScale.value }) { backDispatcher, assertRuntimeUnchanged ->
      for (scale in listOf(1f, 2f)) {
        composeRule.runOnIdle { fontScale.value = scale }
        composeRule.onNode(SemanticsMatcher.keyIsDefined(SemanticsActions.ScrollToIndex)).performScrollToNode(hasText(title))
        for (label in listOf(title, value)) {
          val layouts = mutableListOf<TextLayoutResult>()
          composeRule
            .onNodeWithText(label, useUnmergedTree = true)
            .assertIsDisplayed()
            .performSemanticsAction(SemanticsActions.GetTextLayoutResult) { action -> assertTrue(action(layouts)) }
          val layout = layouts.single()
          // Paragraph width can exceed a tight Text node even when every glyph fits.
          assertFalse("$label must retain every line", layout.multiParagraph.didExceedMaxLines)
          assertTrue("$label must fit vertically", layout.multiParagraph.height <= layout.size.height + 1f)
          assertTrue("$label must fit horizontally", (0 until layout.lineCount).all { layout.getLineLeft(it) >= -1f && layout.getLineRight(it) <= layout.size.width + 1f })
          assertTrue("$scale: $label must not be ellipsized", (0 until layout.lineCount).none(layout::isLineEllipsized))
          assertEquals(label.length, layout.getLineEnd(layout.lineCount - 1, visibleEnd = true))
        }
        assertRuntimeUnchanged()
      }
      composeRule.onNode(SemanticsMatcher.keyIsDefined(SemanticsActions.ScrollToIndex)).performScrollToNode(hasText(nativeString("Appearance")))
      composeRule.onNodeWithContentDescription(settingsRowDisclosureDescription(nativeString("Appearance"), opensRoute = true)).performClick()
      composeRule.onNodeWithText(nativeString("Theme family")).assertIsDisplayed()
      composeRule.runOnIdle { backDispatcher.onBackPressed() }
      composeRule.onNode(SemanticsMatcher.keyIsDefined(SemanticsActions.ScrollToIndex)).performScrollToNode(hasText(nativeString("Licenses")))
      val licensesRow = composeRule.onNodeWithContentDescription(settingsRowDisclosureDescription(nativeString("Licenses"), opensRoute = true))
      assertEquals(
        listOf(nativeString("Licenses")),
        licensesRow
          .fetchSemanticsNode()
          .config[SemanticsProperties.Text]
          .map { it.text },
      )
      licensesRow.performScrollTo().performClick()
      composeRule.onNodeWithText(nativeString("OpenClaw appreciates its partners in the open-source community.")).assertIsDisplayed()
      assertRuntimeUnchanged()
    }
  }

  @Test
  fun threadActivityBelongsToEachSearchResultNotTheSelectedChat() = verifyThreadActivity(queued = false)

  @Test
  fun inactiveQueuedSearchRowsDoNotClaimCurrentWaiting() = verifyThreadActivity(queued = true)

  @Test
  fun inactiveQueuedSidebarRowsDoNotShowQueuedActivity() = verifyThreadActivity(queued = true, sidebar = true)

  @Test
  fun searchGroupsResultsAndKeepsThemWhenMessagesFail() =
    verifyThreadActivity(queued = false, recallHelper = true) { model, messageSearchFails ->
      val query = composeRule.onNode(hasSetTextAction())
      val results = composeRule.onNode(hasTestTag("search-results"))
      val message = hasText("The launch is set for Friday.") and hasClickAction()

      fun awaitResult(matcher: SemanticsMatcher) {
        composeRule.waitUntil(timeoutMillis = 5_000) { runCatching { results.performScrollToNode(matcher) }.isSuccess }
      }
      awaitResult(message)

      messageSearchFails.set(true)
      query.performTextReplacement("Activity ")
      query.performTextReplacement("Activity i")
      awaitResult(hasText(nativeString("Couldn’t search messages")))
      results.performScrollToNode(hasText("Activity idle") and hasClickAction())
      messageSearchFails.set(false)
      results.performScrollToNode(hasText(nativeString("Retry")))
      composeRule.onNodeWithText(nativeString("Retry")).performClick()
      composeRule.waitUntil(timeoutMillis = 5_000) {
        composeRule.onAllNodesWithText(nativeString("Couldn’t search messages")).fetchSemanticsNodes().isEmpty()
      }

      query.performTextReplacement("no-matching-result")
      awaitResult(hasText(nativeString("No results")))
      query.performTextReplacement(" \t ")
      awaitResult(hasText("Activity idle"))
      composeRule.onNode(hasText("Activity recall") and outsideDrawer).assertDoesNotExist()
      query.performTextReplacement("Activity recall")
      awaitResult(hasText("Activity recall"))
      query.assertIsFocused()
      assertEquals("agent:main:selected-elsewhere", model.chatSessionKey.value)
    }

  @Test
  fun offlineSearchSaysItCoversSavedSessions() {
    withShell(HomeDestination.Settings) { _, assertRuntimeUnchanged ->
      composeRule.onNodeWithContentDescription(nativeString("Search settings")).performClick()
      composeRule.onNode(hasSetTextAction()).performTextReplacement("no-matching-result")
      composeRule.onNodeWithText(nativeString("Saved sessions only")).assertIsDisplayed()
      composeRule.onNode(hasSetTextAction()).assertIsFocused()
      assertRuntimeUnchanged()
    }
  }

  private fun verifyThreadActivity(
    queued: Boolean,
    sidebar: Boolean = false,
    recallHelper: Boolean = false,
    verifySearch: (MainViewModel, AtomicBoolean) -> Unit = { _, _ -> },
  ) {
    val selectedKey = "agent:main:selected-elsewhere"
    val activeKey = "agent:main:activity-active"
    val idleKey = "agent:main:activity-idle"
    val finishedKey = "agent:main:activity-finished"
    val queuedKey = "agent:main:activity-queued"
    val runStatus = if (queued) "queued" else "running"
    val recallKey = "agent:main:active-memory:0123456789ab"
    val expectedKeys =
      setOf(selectedKey, activeKey, idleKey, finishedKey) +
        (if (queued) setOf(queuedKey) else emptySet()) +
        (if (recallHelper) setOf(recallKey, "agent:main:activity-fifth", "agent:main:activity-sixth") else emptySet())
    val recallRow = if (recallHelper) """{"key":"$recallKey","agentId":"main","label":"Activity recall"},""" else ""
    val suggestionRows = if (recallHelper) """,{"key":"agent:main:activity-fifth","agentId":"main","label":"Activity fifth"},{"key":"agent:main:activity-sixth","agentId":"main","label":"Activity sixth"}""" else ""
    val queuedRow = if (queued) """,{"key":"$queuedKey","agentId":"main","label":"Activity queued","hasActiveRun":true,"activeRunIds":["queued-run"],"status":"queued"}""" else ""
    lateinit var model: MainViewModel
    lateinit var controller: ChatController
    val historyReads = AtomicInteger()
    val sessionReads = AtomicInteger()
    var restoreRequest: () -> Unit = {}
    val selectedBusy = AtomicBoolean(true)
    val messageSearchFails = AtomicBoolean(false)

    fun selectedState(busy: Boolean) =
      if (busy) {
        """"hasActiveRun":true,"activeRunIds":["selected-run"],"status":"running""""
      } else {
        """"hasActiveRun":false,"activeRunIds":[],"status":"idle""""
      }

    fun history(): String {
      val busy = selectedBusy.get()
      val inFlight = if (busy) ""","inFlightRun":{"runId":"selected-run","text":"Synthetic selected response"}""" else ""
      return """{"sessionId":"selected-elsewhere","messages":[],${selectedState(busy)}$inFlight}"""
    }

    fun sessions() = """{"sessions":[$recallRow{"key":"$selectedKey","agentId":"main","label":"Selected elsewhere",${selectedState(selectedBusy.get())}},{"key":"$activeKey","agentId":"main","label":"Activity active","status":"$runStatus"},{"key":"$idleKey","agentId":"main","label":"Activity idle","hasActiveRun":false,"activeRunIds":[],"status":"$runStatus"},{"key":"$finishedKey","agentId":"main","label":"Activity finished","hasActiveRun":true,"activeRunIds":["stale-run"],"status":"done"}$queuedRow$suggestionRows]}"""
    try {
      withShell(
        HomeDestination.Settings,
        prepare = { viewModel, prefs ->
          model = viewModel
          val app = RuntimeEnvironment.getApplication() as NodeApp
          val runtime = NodeRuntime(app, prefs, NodeRuntimeMode.ScreenshotFixture)
          bindNodeRuntimeTestFixture(app, runtime)
          model.enterScreenshotFixtureMode(AndroidScreenshotScene.Chat)
          controller = ReflectionHelpers.getField<ChatController>(runtime, "chat")
          val field = ChatController::class.java.getDeclaredField("requestGatewayForGateway").apply { isAccessible = true }

          @Suppress("UNCHECKED_CAST")
          val original = field.get(controller) as suspend (String, String, String?) -> String
          val request: suspend (String, String, String?) -> String = { gatewayId, method, params ->
            when (method) {
              "chat.history" -> {
                historyReads.incrementAndGet()
                history()
              }

              "sessions.search" -> {
                check(!messageSearchFails.get()) { "search unavailable" }
                if (params.orEmpty().contains("\"Activity\"")) {
                  """{"results":[{"sessionKey":"$idleKey","sessionId":"idle","messageId":"m1","role":"assistant","timestamp":1,"snippet":"The launch is set for Friday.","score":1}],"sessions":[{"key":"$idleKey","agentId":"main","label":"Activity idle"}]}"""
                } else {
                  """{"results":[]}"""
                }
              }

              else -> {
                if (method == "sessions.list" && params.orEmpty().contains("no-matching-result")) """{"sessions":[]}""" else original(gatewayId, method, params)
              }
            }
          }
          val listField = ChatController::class.java.getDeclaredField("requestGateway").apply { isAccessible = true }

          @Suppress("UNCHECKED_CAST")
          val originalListRequest = listField.get(controller) as suspend (String, String?) -> String
          val listRequest: suspend (String, String?) -> String = { method, params ->
            if (method == "sessions.list") {
              sessionReads.incrementAndGet()
              if (params.orEmpty().contains("no-matching-result")) """{"sessions":[]}""" else sessions()
            } else {
              originalListRequest(method, params)
            }
          }
          field.set(controller, request)
          listField.set(controller, listRequest)
          restoreRequest = {
            field.set(controller, original)
            listField.set(controller, originalListRequest)
          }
          // The ordinary new selection fences the constructor's earlier fixture history.
          controller.load(selectedKey, ownerAgentId = "main")
          controller.refreshSessions(limit = 20)
        },
      ) { _, _ ->
        composeRule.waitUntil(timeoutMillis = 5_000) {
          composeRule.runOnIdle {
            model.chatSessionKey.value == selectedKey && !model.chatHistoryLoading.value &&
              model.chatHealthOk.value && model.pendingRunCount.value == 1 &&
              model.chatSessions.value
                .map { it.key }
                .toSet() == expectedKeys
          }
        }
        assertTrue("The bound history fixture must have been read", historyReads.get() > 0)
        assertTrue("The unbound active-list fixture must have been read", sessionReads.get() > 0)
        val observed = model.chatSessions.value.associateBy { it.key }
        assertTrue(observed.getValue(activeKey).hasActiveRun == null)
        assertEquals(false, observed.getValue(idleKey).hasActiveRun)
        assertEquals(runStatus, observed.getValue(activeKey).status)
        assertEquals(runStatus, observed.getValue(idleKey).status)
        assertEquals(true, observed.getValue(finishedKey).hasActiveRun)
        assertEquals("done", observed.getValue(finishedKey).status)
        if (queued) {
          assertEquals(true, observed.getValue(queuedKey).hasActiveRun)
          assertEquals("queued", observed.getValue(queuedKey).status)
        }
        if (sidebar) {
          composeRule.onNodeWithTag("sidebar-open-settings").performClick()
          composeRule.onNodeWithText(nativeString("Recent")).performScrollTo()
          for ((title, state) in listOf("Activity active" to "Queued", "Activity queued" to "Queued", "Activity idle" to null, "Activity finished" to null)) {
            val row =
              composeRule
                .onNode(hasText(title) and hasClickAction() and hasAnyAncestor(hasTestTag("sidebar-drawer")))
                .performScrollTo()
                .assertIsDisplayed()
            assertEquals("$title must describe current activity", state?.let { nativeString(it) }, row.fetchSemanticsNode().config.getOrNull(SemanticsProperties.StateDescription))
          }
          composeRule.onNodeWithContentDescription("Close navigation menu").performClick()
          return@withShell
        }
        composeRule.onNodeWithContentDescription(nativeString("Search settings")).performClick()
        composeRule.onNode(hasSetTextAction()).performTextReplacement("Activity")
        val searchResults = hasTestTag("search-results")

        fun assertResultActivity() {
          val labels =
            listOf("Activity active" to if (queued) "Queued" else "Working", "Activity idle" to null, "Activity finished" to null) +
              if (queued) listOf("Activity queued" to "Queued") else emptyList()
          for ((title, state) in labels) {
            composeRule.onNode(searchResults).performScrollToNode(hasText(title) and hasClickAction())
            val row = composeRule.onNode(hasText(title) and hasClickAction() and hasAnyAncestor(searchResults)).assertIsDisplayed()
            assertEquals("$title must describe current activity", state?.let { nativeString(it) }, row.fetchSemanticsNode().config.getOrNull(SemanticsProperties.StateDescription))
          }
          assertEquals("Search does not switch the unrelated selected chat", selectedKey, model.chatSessionKey.value)
        }
        assertResultActivity()
        assertEquals(1, controller.pendingRunCount.value)

        selectedBusy.set(false)
        composeRule.runOnIdle {
          controller.handleGatewayEvent("chat", """{"sessionKey":"$selectedKey","runId":"selected-run","state":"aborted"}""")
          controller.refreshSessions(limit = 20)
        }
        composeRule.waitUntil(timeoutMillis = 5_000) {
          composeRule.runOnIdle {
            val rows = model.chatSessions.value.associateBy { it.key }
            model.chatSessionKey.value == selectedKey && !model.chatHistoryLoading.value &&
              model.chatHealthOk.value && model.pendingRunCount.value == 0 &&
              rows.keys == expectedKeys &&
              rows[selectedKey]?.hasActiveRun == false &&
              rows[activeKey]?.let { it.hasActiveRun == null && it.status == runStatus } == true &&
              rows[idleKey]?.let { it.hasActiveRun == false && it.status == runStatus } == true &&
              rows[finishedKey]?.let { it.hasActiveRun == true && it.status == "done" } == true
          }
        }
        assertResultActivity()
        assertEquals(0, controller.pendingRunCount.value)
        verifySearch(model, messageSearchFails)
      }
    } finally {
      restoreRequest()
    }
  }

  private val outsideDrawer = hasAnyAncestor(hasTestTag("sidebar-drawer")).not()

  private fun verifyAppearanceSearch(origin: HomeDestination) {
    val fromSettings = origin == HomeDestination.Settings
    val originTag = if (fromSettings) "sidebar-open-settings" else "sidebar-open-overview"
    val searchDescription = if (fromSettings) nativeString("Search settings") else nativeString("Search")
    val appearance = nativeString("Appearance")
    withShell(origin) { backDispatcher, assertRuntimeUnchanged ->
      fun assertOrigin() {
        composeRule.onNode(hasSetTextAction()).assertDoesNotExist()
        composeRule.onNodeWithTag(originTag).assertIsDisplayed()
        composeRule.onNodeWithText(nativeString("Theme family")).assertDoesNotExist()
        assertRuntimeUnchanged()
      }

      fun searchAppearance() {
        composeRule.onNode(hasContentDescription(searchDescription) and outsideDrawer).performClick()
        composeRule.onNode(hasSetTextAction()).performTextReplacement(appearance)
        assertRuntimeUnchanged()
      }
      assertOrigin()
      searchAppearance()
      if (fromSettings) {
        composeRule.onNodeWithContentDescription(nativeString("Close search")).performClick()
      } else {
        composeRule.runOnIdle { backDispatcher.onBackPressed() }
      }
      assertOrigin()
      searchAppearance()
      // Settings Home remains below the search page.
      val searchResults = hasTestTag("search-results")
      composeRule
        .onNode(hasText(appearance) and hasClickAction() and hasAnyAncestor(searchResults))
        .assertIsDisplayed()
        .performClick()
      composeRule.onNode(hasSetTextAction()).assertDoesNotExist()
      composeRule.onNodeWithText(nativeString("Theme family")).assertIsDisplayed()
      assertRuntimeUnchanged()
      if (fromSettings) {
        composeRule.runOnIdle { backDispatcher.onBackPressed() }
      } else {
        composeRule.onNodeWithContentDescription(nativeString("Back")).performClick()
      }
      assertOrigin()
    }
  }

  private fun withShell(
    origin: HomeDestination,
    modifier: Modifier = Modifier,
    fontScale: () -> Float = { 1f },
    prepare: (MainViewModel, SecurePrefs) -> Unit = { _, _ -> },
    verify: (OnBackPressedDispatcher, () -> Unit) -> Unit,
  ) {
    val app = RuntimeEnvironment.getApplication() as NodeApp
    val originalRuntime = app.peekRuntime()
    val prefs = SecurePrefs(app, app.getSharedPreferences("settings-search-${UUID.randomUUID()}", Context.MODE_PRIVATE))
    val viewModel = MainViewModel(app, prefs, SavedStateHandle())
    val models = ViewModelStore().apply { put("settings-search", viewModel) }
    lateinit var backDispatcher: OnBackPressedDispatcher
    try {
      val gateway = GatewayEndpoint.manual("127.0.0.1", 19000, false)
      prefs.gatewayRegistry.upsert(GatewayRegistryEntry(gateway.stableId, GatewayRegistryEntryKind.MANUAL, "Search gateway"))
      prepare(viewModel, prefs)
      viewModel.requestHomeDestination(origin)
      composeRule.setContent {
        backDispatcher = checkNotNull(LocalOnBackPressedDispatcherOwner.current).onBackPressedDispatcher
        DeviceConfigurationOverride(DeviceConfigurationOverride.FontScale(fontScale())) {
          ShellScreen(viewModel = viewModel, modifier = modifier)
        }
      }
      composeRule.waitForIdle()
      verify(backDispatcher) {
        composeRule.runOnIdle { assertSame("Local Settings must preserve the process runtime owner", originalRuntime, app.peekRuntime()) }
      }
    } finally {
      try {
        models.clear()
      } finally {
        val currentRuntime = app.peekRuntime()
        if (currentRuntime !== originalRuntime) {
          ReflectionHelpers.setField(app, "runtimeInstance", originalRuntime)
          currentRuntime?.let(::closeNodeRuntimeTestFixture)
        }
      }
    }
  }
}
