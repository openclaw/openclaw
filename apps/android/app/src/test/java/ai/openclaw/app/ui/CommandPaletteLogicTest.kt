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
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeText
import ai.openclaw.app.i18n.verbatimText
import ai.openclaw.app.ui.design.assertCompleteText
import android.content.Context
import android.graphics.Bitmap
import androidx.activity.OnBackPressedDispatcher
import androidx.activity.compose.LocalOnBackPressedDispatcherOwner
import androidx.compose.foundation.layout.width
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ChatBubbleOutline
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.DeviceConfigurationOverride
import androidx.compose.ui.test.FontScale
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasAnyDescendant
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasScrollAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.dp
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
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
import java.io.File
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w360dp-h800dp-420dpi")
class CommandPaletteLogicTest {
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
      val searchResults = hasScrollAction() and hasAnyDescendant(hasSetTextAction())
      composeRule
        .onNode(hasText(page) and hasClickAction() and hasSetTextAction().not() and hasAnyAncestor(searchResults))
        .performScrollTo()
        .performClick()
      composeRule.onNodeWithText(pageDescription).assertIsDisplayed()
      composeRule.onNodeWithContentDescription(nativeString("Back")).performClick()
      composeRule.onNodeWithTag("sidebar-open-overview").assertIsDisplayed()
      assertRuntimeUnchanged()
    }
  }

  @Test
  fun localizedCopyDrivesRenderingAndSearchWithoutChangingActionIdentity() {
    val item =
      CommandItem(
        action = CommandAction.Chat,
        title = verbatimText("Ouvrir le chat"),
        subtitle = verbatimText("Démarrer ou poursuivre une conversation"),
        icon = Icons.Outlined.ChatBubbleOutline,
      )

    assertEquals("Ouvrir le chat", item.title.resolveNativeText())
    assertEquals("Démarrer ou poursuivre une conversation", item.subtitle.resolveNativeText())
    assertTrue(item.matches("ouvrir"))
    assertTrue(item.matches("OUVRIR"))
    assertTrue(item.matches("conversation"))
    assertFalse(item.matches("open chat"))
    assertTrue(item.copy(title = verbatimText("İletişim")).matches("iletişim"))
    assertEquals(CommandAction.Chat, item.action)
  }

  @Test
  fun sessionSearchIgnoresQueryCase() {
    assertTrue(commandSessionMatches(title = "Incident Review", query = "INCIDENT"))
    assertTrue(commandSessionMatches(title = "Incident Review", query = "review"))
    assertFalse(commandSessionMatches(title = "Incident Review", query = "deployment"))
  }

  @Test
  fun accessibilityDescriptionUsesLocalizedActionCopyWithoutDuplicateVerbs() {
    val chatDescription =
      commandActionAccessibilityDescription(CommandAction.Chat, "Ouvrir le chat") { _, _ ->
        error("verb-led commands should use their localized title directly")
      }
    val settingsDescription =
      commandActionAccessibilityDescription(CommandAction.Settings(SettingsRoute.Home), "Paramètres") { source, title ->
        assertEquals("Open \${row.title}", source)
        "Ouvrir $title"
      }

    assertEquals("Ouvrir le chat", chatDescription)
    assertEquals("Ouvrir Paramètres", settingsDescription)
  }

  @Test
  fun settingsCommandsUseTypedDestinationsAndCategoriesWithoutDuplicatingProviders() {
    val providerAction = CommandAction.Settings(SettingsRoute.ProvidersModels)
    val providerSubtitle = "2 providers ready"
    val quickActions = commandItems(query = "", desktopObserveAvailable = false, providerSubtitle = providerSubtitle)
    assertEquals("Empty search must keep the compact quick-action menu", 5, quickActions.size)
    assertEquals(providerSubtitle, quickActions.single { it.action == providerAction }.subtitle.resolveNativeText())

    val categoryMatches = commandItems(query = nativeString("Configuration"), desktopObserveAvailable = false, providerSubtitle = providerSubtitle)
    assertEquals(providerSubtitle, categoryMatches.single { it.action == providerAction }.subtitle.resolveNativeText())
    val workspaceMatches = commandItems(query = nativeString("Workspace"), desktopObserveAvailable = false, providerSubtitle = providerSubtitle)
    assertTrue(workspaceMatches.any { it.action == CommandAction.Settings(SettingsRoute.CronJobs) })
    assertTrue(workspaceMatches.any { it.action == CommandAction.Settings(SettingsRoute.Usage) })
    assertFalse(workspaceMatches.any { it.action == providerAction })

    // These destinations are outside the main Settings row group but still own routes.
    listOf(nativeString("Profile") to SettingsRoute.Profile, nativeString("Licenses") to SettingsRoute.Licenses).forEach { (query, route) ->
      val matches = commandItems(query = query, desktopObserveAvailable = false, providerSubtitle = providerSubtitle)
      assertEquals(query, matches.single { it.action == CommandAction.Settings(route) }.title.resolveNativeText())
    }
  }

  @Test
  fun desktopCommandsRequireAvailabilityAndSearchDoesNotExposeSignOut() {
    val query = nativeString("Desktop")
    assertTrue(commandItems(query = query, desktopObserveAvailable = false, providerSubtitle = "Ready").isEmpty())
    assertEquals(
      listOf(CommandAction.Settings(SettingsRoute.Desktop)),
      commandItems(query = query, desktopObserveAvailable = true, providerSubtitle = "Ready").map { it.action },
    )
    assertTrue(commandItems(query = nativeString("Sign out"), desktopObserveAvailable = true, providerSubtitle = "Ready").isEmpty())
  }

  @Test
  @GraphicsMode(GraphicsMode.Mode.NATIVE)
  @Config(qualifiers = "fr-w320dp-h800dp-420dpi")
  fun settingsRowsKeepLocalizedTitlesAndStatusesReadable() {
    val fontScale = mutableStateOf(1f)
    val title = nativeString("Appearance")
    val value = nativeString("Dark")
    assertEquals("Apparence", title)
    withShell(HomeDestination.Settings, Modifier.width(320.dp), { fontScale.value }) { backDispatcher, assertRuntimeUnchanged ->
      for (scale in listOf(1f, 2f)) {
        composeRule.runOnIdle { fontScale.value = scale }
        composeRule.onNode(hasText(title) and hasClickAction()).performScrollTo()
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
      composeRule.onNode(hasText(title) and hasClickAction()).performScrollTo().performClick()
      composeRule.onNodeWithText(nativeString("Theme family")).assertIsDisplayed()
      composeRule.runOnIdle { backDispatcher.onBackPressed() }
      composeRule.onNode(hasText(nativeString("Licenses")) and hasClickAction()).assertDoesNotExist()
      composeRule.onNode(hasText(nativeString("About")) and hasClickAction()).performScrollTo().performClick()
      composeRule.onNode(hasText(nativeString("Licenses")) and hasClickAction()).performScrollTo().performClick()
      composeRule.onNodeWithText("AndroidX Compose").performScrollTo().assertIsDisplayed()
      assertRuntimeUnchanged()
    }
  }

  @Test
  @GraphicsMode(GraphicsMode.Mode.NATIVE)
  @Config(qualifiers = "fr-w320dp-h800dp-420dpi")
  fun quickActionTitlesAndDescriptionsRemainReadableAtLargeFont() {
    val fontScale = mutableStateOf(1f)
    val labels =
      listOf(
        "Open Chat",
        "Start or continue a conversation",
        "Start Voice",
        "Talk or dictate with OpenClaw",
        "Browse Threads",
        "Find previous conversations",
        "Providers & models",
        "Connect Gateway to view providers",
        "Settings",
        "Gateway, voice, notifications, privacy",
      ).map { nativeString(it) }
    val evidence = File("build/outputs/search-action-readability", UUID.randomUUID().toString())
    assertTrue(evidence.mkdirs())
    withShell(HomeDestination.Settings, Modifier.width(320.dp), { fontScale.value }) { _, assertRuntimeUnchanged ->
      val searchResults = hasScrollAction() and hasAnyDescendant(hasSetTextAction())
      val failures = mutableListOf<String>()
      for (scale in listOf(1f, 2f)) {
        composeRule.runOnIdle { fontScale.value = scale }
        composeRule.onNodeWithContentDescription(nativeString("Search settings")).performClick()
        try {
          composeRule.onNode(hasText("OC") and hasAnyAncestor(searchResults), useUnmergedTree = true).assertCompleteText("OC")
        } catch (error: AssertionError) {
          failures += "$scale: avatar OC: ${error.message}"
        }
        for ((index, label) in labels.withIndex()) {
          val node = composeRule.onNode(hasText(label) and hasAnyAncestor(searchResults), useUnmergedTree = true)
          node.performScrollTo().assertIsDisplayed()
          File(evidence, "$scale-$index.png").outputStream().use {
            assertTrue(
              composeRule
                .onRoot()
                .captureToImage()
                .asAndroidBitmap()
                .compress(Bitmap.CompressFormat.PNG, 100, it),
            )
          }
          try {
            node.assertCompleteText(label)
          } catch (error: AssertionError) {
            failures += "$scale: $label: ${error.message}"
          }
          if (index % 2 == 0) {
            val action = composeRule.onNode(hasText(label) and hasClickAction() and hasAnyAncestor(searchResults)).fetchSemanticsNode()
            val clickLabel = if (index < 6) label else nativeString("Open \${row.title}", label)
            assertEquals(clickLabel, action.config[SemanticsActions.OnClick].label)
          }
          assertRuntimeUnchanged()
        }
        composeRule.onNode(hasText(nativeString("Settings")) and hasClickAction() and hasAnyAncestor(searchResults)).performClick()
        composeRule.onNode(hasSetTextAction()).assertDoesNotExist()
        composeRule.onNodeWithTag("sidebar-open-settings").assertIsDisplayed()
        assertRuntimeUnchanged()
      }
      assertTrue("Quick actions must expose their complete title and description:\n${failures.joinToString("\n")}", failures.isEmpty())
    }
  }

  @Test
  fun threadActivityBelongsToEachSearchResultNotTheSelectedChat() = verifyThreadActivity(queued = false)

  @Test
  fun inactiveQueuedSearchRowsDoNotClaimCurrentWaiting() = verifyThreadActivity(queued = true)

  @Test
  fun inactiveQueuedSidebarRowsDoNotShowQueuedActivity() = verifyThreadActivity(queued = true, sidebar = true)

  @Test
  fun matchingThreadsReplaceEmptyActionsWithoutLosingQueryFocus() =
    verifyThreadActivity(queued = false, recallHelper = true) { model ->
      val query = composeRule.onNode(hasSetTextAction())
      val searchResults = hasScrollAction() and hasAnyDescendant(hasSetTextAction())
      val actions = composeRule.onNodeWithText(nativeString("Quick actions"), ignoreCase = true)
      val emptyActions = composeRule.onNodeWithText(nativeString("No actions found"))
      query.assertIsFocused().assertTextEquals("Activity")
      emptyActions.assertDoesNotExist()
      actions.assertDoesNotExist()

      assertTrue(model.isConnected.value)
      query.performTextReplacement("no-matching-result")
      emptyActions.assertIsDisplayed()
      actions.assertIsDisplayed()
      composeRule.onNodeWithText(nativeString("No matching threads yet.")).assertIsDisplayed()
      query.assertIsFocused().assertTextEquals("no-matching-result")

      query.performTextReplacement(nativeString("Appearance"))
      emptyActions.assertDoesNotExist()
      actions.assertIsDisplayed()
      composeRule.onNode(hasText(nativeString("Appearance")) and hasClickAction() and hasSetTextAction().not() and hasAnyAncestor(searchResults)).assertIsDisplayed()
      composeRule.onNodeWithText(nativeString("No matching threads yet.")).assertIsDisplayed()

      val suggestions = listOf("Selected elsewhere", "Activity active", "Activity idle", "Activity finished", "Activity fifth")
      val suggestionTitles = suggestions.map { hasText(it) }.reduce { left, right -> left or right }
      for (blank in listOf("", " \t ")) {
        query.performTextReplacement(blank)
        actions.assertIsDisplayed()
        composeRule.onNodeWithText(nativeString("Open Chat")).assertIsDisplayed()
        composeRule.onNode(hasText("Activity recall") and outsideDrawer).assertDoesNotExist()
        composeRule.onNode(hasText("Activity sixth") and outsideDrawer).assertDoesNotExist()
        assertEquals(
          suggestions,
          composeRule
            .onAllNodes(suggestionTitles and hasClickAction() and hasAnyAncestor(searchResults))
            .fetchSemanticsNodes()
            .map { it.config[SemanticsProperties.Text].first().text },
        )
      }
      query.performTextReplacement("Activity recall")
      composeRule.onNode(hasText("Activity recall") and hasSetTextAction().not() and hasAnyAncestor(searchResults)).assertExists()
      query.performTextReplacement("Activity")
      query.assertIsFocused().assertTextEquals("Activity")
      emptyActions.assertDoesNotExist()
      actions.assertDoesNotExist()
      composeRule.onNode(hasText("Activity idle") and outsideDrawer).assertIsDisplayed()
      assertEquals("agent:main:selected-elsewhere", model.chatSessionKey.value)
      query.performTextReplacement("Research")
      val archived = hasText("Research notes") and hasClickAction() and hasAnyAncestor(searchResults)
      composeRule.waitUntil(10_000) { composeRule.onAllNodes(archived).fetchSemanticsNodes().isNotEmpty() }
      composeRule
        .onNode(archived)
        .performScrollTo()
        .assertIsDisplayed()
        .performClick()
      composeRule.waitUntil(5_000) { model.chatSessionKey.value == "agent:main:research" }
    }

  @Test
  fun emptyOfflineSearchRetainsConnectionGuidance() {
    withShell(HomeDestination.Settings) { _, assertRuntimeUnchanged ->
      composeRule.onNodeWithContentDescription(nativeString("Search settings")).performClick()
      composeRule.onNode(hasSetTextAction()).performTextReplacement("no-matching-result")
      composeRule.onNodeWithText(nativeString("No actions found")).assertIsDisplayed()
      composeRule.onNodeWithText(nativeString("Connect the Gateway to search threads.")).assertIsDisplayed()
      composeRule.onNode(hasSetTextAction()).assertIsFocused()
      assertRuntimeUnchanged()
    }
  }

  private fun verifyThreadActivity(
    queued: Boolean,
    sidebar: Boolean = false,
    recallHelper: Boolean = false,
    verifySearch: (MainViewModel) -> Unit = {},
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
              "sessions.list" -> {
                val query = Json.parseToJsonElement(requireNotNull(params)).jsonObject
                if (query["archived"] == JsonPrimitive(true) && query["search"] == JsonPrimitive("Research")) {
                  """{"sessions":[{"key":"agent:main:research","agentId":"main","sessionId":"research","label":"Research notes","archived":true,"updatedAt":1700000000000}]}"""
                } else {
                  """{"sessions":[]}"""
                }
              }

              "chat.history" -> {
                historyReads.incrementAndGet()
                history()
              }

              else -> {
                original(gatewayId, method, params)
              }
            }
          }
          val listField = ChatController::class.java.getDeclaredField("requestGateway").apply { isAccessible = true }

          @Suppress("UNCHECKED_CAST")
          val originalListRequest = listField.get(controller) as suspend (String, String?) -> String
          val listRequest: suspend (String, String?) -> String = { method, params ->
            if (method == "sessions.list") {
              sessionReads.incrementAndGet()
              sessions()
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
        val searchResults = hasScrollAction() and hasAnyDescendant(hasSetTextAction())

        fun assertResultActivity() {
          val labels =
            listOf("Activity active" to if (queued) "Waiting for a concurrency slot" else "Assistant working", "Activity idle" to "OpenClaw thread", "Activity finished" to "OpenClaw thread") +
              if (queued) listOf("Activity queued" to "Waiting for a concurrency slot") else emptyList()
          for ((title, subtitle) in labels) {
            composeRule
              .onNode(hasText(title) and hasClickAction() and hasAnyAncestor(searchResults))
              .performScrollTo()
              .assertIsDisplayed()
              .assertTextContains(nativeString(subtitle))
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
        verifySearch(model)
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
      composeRule.onNodeWithText(nativeString("No actions found")).assertDoesNotExist()
      // Settings Home remains below the palette; scope the result to its query container.
      val searchResults = hasScrollAction() and hasAnyDescendant(hasSetTextAction())
      composeRule
        .onNode(hasText(appearance) and hasClickAction() and hasSetTextAction().not() and hasAnyAncestor(searchResults))
        .performScrollTo()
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
