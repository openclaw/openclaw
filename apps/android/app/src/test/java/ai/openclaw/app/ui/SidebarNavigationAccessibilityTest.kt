package ai.openclaw.app.ui

import ai.openclaw.app.AndroidScreenshotFixture
import ai.openclaw.app.GatewayConnectionDisplay
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NodeApp
import ai.openclaw.app.NodeRuntime
import ai.openclaw.app.NodeRuntimeMode
import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.bindNodeRuntimeTestFixture
import ai.openclaw.app.chat.ChatCommandOutbox
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatOutboxItem
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.RoomChatCommandOutbox
import ai.openclaw.app.closeNodeRuntimeTestFixture
import ai.openclaw.app.gateway.GatewayRegistryEntry
import ai.openclaw.app.gateway.GatewayRegistryEntryKind
import ai.openclaw.app.i18n.NativeStringResources
import ai.openclaw.app.ui.chat.PendingAttachment
import ai.openclaw.app.ui.design.ClawDesignTheme
import android.content.Context
import android.graphics.Bitmap
import android.provider.Settings
import androidx.activity.OnBackPressedDispatcher
import androidx.activity.compose.LocalOnBackPressedDispatcherOwner
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.printToString
import androidx.core.os.LocaleListCompat
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.onCompletion
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.util.ReflectionHelpers
import java.io.File

/** Exercises actions on the production sidebar, including its ViewModel and persisted preferences. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36], qualifiers = "en-rUS-w320dp-h800dp-mdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class SidebarNavigationAccessibilityTest {
  @get:Rule val composeRule = createComposeRule()
  private val models = ViewModelStore()
  private val mounted = mutableStateOf(true)
  private val sidebarVisible = mutableStateOf(true)
  private val selections = mutableListOf<SidebarDestination>()
  private val selectedSessions = mutableListOf<String>()
  private val displayedSessions = mutableStateOf(emptyList<ChatSessionEntry>())
  private lateinit var app: NodeApp
  private lateinit var prefs: SecurePrefs
  private lateinit var runtime: NodeRuntime
  private lateinit var model: MainViewModel
  private var previousRuntime: NodeRuntime? = null
  private var previousScale: String? = null
  private lateinit var backDispatcher: OnBackPressedDispatcher

  @Before
  fun setUp() {
    app = RuntimeEnvironment.getApplication() as NodeApp
    app
      .getSharedPreferences("openclaw.node", Context.MODE_PRIVATE)
      .edit()
      .clear()
      .commit()
    prefs = newPrefs()
    prefs.setDisplayName("OpenClaw")
    previousRuntime = app.peekRuntime()
    runtime = NodeRuntime(app, prefs, NodeRuntimeMode.ScreenshotFixture)
    bindNodeRuntimeTestFixture(app, runtime)
    model = MainViewModel(app, prefs, SavedStateHandle()).also { models.put("sidebar", it) }
    previousScale = Settings.Global.getString(app.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE)
    Settings.Global.putFloat(app.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 0f)
    NativeStringResources.install(app)
    NativeStringResources.setApplicationLocales(LocaleListCompat.forLanguageTags("en"))
  }

  @After
  fun tearDown() {
    composeRule.runOnIdle { mounted.value = false }
    models.clear()
    try {
      closeNodeRuntimeTestFixture(runtime)
    } finally {
      bindNodeRuntimeTestFixture(app, previousRuntime)
      Settings.Global.putString(app.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, previousScale)
      NativeStringResources.setApplicationLocales(LocaleListCompat.getEmptyLocaleList())
    }
  }

  @Test
  fun pagesSheetPinsMovesAndResetsShortcutsWithoutNavigating() {
    showSidebar()
    composeRule.onNodeWithText("Home").assertIsSelected()
    composeRule.onNodeWithText("More").performClick()
    page("Home").assertDoesNotExist()
    composeRule.onNodeWithText("Edit pages").performClick()
    composeRule.onNodeWithText("Reset").assertDoesNotExist()
    composeRule.onNodeWithContentDescription("Move Sessions up").assertIsNotEnabled()
    composeRule.onNodeWithContentDescription("Move Usage down").assertIsNotEnabled()

    composeRule.onNodeWithContentDescription("Move Automations up").performClick()
    page("Files").performScrollTo().assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "Not pinned")).performClick()
    page("Files").assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "Pinned"))
    assertPersisted("automations", "threads", "usage", "files")
    composeRule.onNodeWithText("Reset").performClick()
    assertPersisted("threads", "automations", "usage")
    composeRule.onNodeWithText("Done").performClick()
    composeRule.runOnIdle { assertTrue(selections.isEmpty()) }

    page("Activity").performScrollTo().performClick()
    composeRule.runOnIdle { assertEquals(listOf(SidebarDestination.Activity), selections) }
  }

  @Test
  fun defaultPagesAndOfflineSettingsUseTheExistingShellNavigation() {
    composeRule.setContent {
      if (mounted.value) {
        backDispatcher = requireNotNull(LocalOnBackPressedDispatcherOwner.current).onBackPressedDispatcher
        ShellScreen(model)
      }
    }
    composeRule.onNodeWithTag("sidebar-open-overview").assertIsDisplayed().performClick()
    capture("default-sidebar")
    assertDefaultRows()
    assertFalse(model.gatewayConnectionDisplay.value.isConnected)
    val settings = composeRule.onNodeWithContentDescription("Settings").assertIsDisplayed().assertIsEnabled()
    val gear = settings.fetchSemanticsNode()
    assertTrue("Settings touch target", gear.size.width >= 48 && gear.size.height >= 48)
    settings.performClick()
    composeRule.onNodeWithContentDescription("Search settings").assertIsDisplayed()
    capture("offline-settings")
    composeRule.runOnIdle { backDispatcher.onBackPressed() }
    composeRule.onNodeWithTag("sidebar-open-overview").assertIsDisplayed().performClick()
    sidebarRow("Sessions").performClick()
    composeRule.onNodeWithContentDescription("Show Sidebar").performClick()
    composeRule.onNodeWithContentDescription("Settings").performClick()
    composeRule.onNodeWithContentDescription("Search settings").assertIsDisplayed()
    composeRule.runOnIdle { backDispatcher.onBackPressed() }
    composeRule.onNodeWithContentDescription("Show Sidebar").performClick()
    sidebarRow("Sessions").assertIsSelected()
  }

  @Test
  fun unsentLocalDraftsRemainSelectableOnlyForTheirGatewayAndAgent() {
    for (gatewayId in listOf("gateway-a", "gateway-b")) {
      prefs.gatewayRegistry.upsert(GatewayRegistryEntry(stableId = gatewayId, kind = GatewayRegistryEntryKind.MANUAL, name = gatewayId))
    }
    prefs.gatewayRegistry.setActive("gateway-a")
    val owner = ChatComposerOwner("gateway-a", "main", "agent:main:android-draft")
    val fileOwner = owner.copy(sessionKey = "agent:main:android-file")
    val queued = ChatSessionEntry(key = "agent:main:android-queued", ownerAgentId = "main", updatedAtMs = 20, localFallbackTitle = "Queued conversation")
    val saved = ChatSessionEntry(key = "agent:main:android-saved", sessionId = "saved-session", ownerAgentId = "main", updatedAtMs = 10, displayName = "Saved conversation")
    runBlocking {
      val outbox = ReflectionHelpers.getField<ChatCommandOutbox>(runtime, "chatCommandOutbox")
      outbox.rememberChatOrigin(owner.sessionKey, "agent:main:main")
      outbox.rememberChatOrigin(fileOwner.sessionKey, "")
    }
    showSidebar(sessions = listOf(queued, saved), activeSessionKey = saved.key)
    composeRule.onNodeWithText("Plan the weekend").assertDoesNotExist()
    composeRule.runOnIdle {
      val drafts = model.chatComposerState.textDrafts
      drafts[owner] = "Plan the weekend"
      drafts[owner.copy(gatewayStableId = "gateway-b")] = "Other gateway draft"
      drafts[owner.copy(agentId = "scout", sessionKey = "agent:scout:android-draft")] = "Other agent draft"
      drafts[owner.copy(sessionKey = "agent:main:android-unverified", routingVerified = false)] = "Unverified draft"
      drafts[owner.copy(sessionKey = queued.key)] = "Queued follow-up draft"
      drafts[owner.copy(sessionKey = saved.key)] = "Existing conversation draft"
    }

    awaitDraft("Plan the weekend")
    queueChat(queued)
    composeRule.onNodeWithText("Plan the weekend").assertIsDisplayed().performClick()
    composeRule.onNodeWithText("Other gateway draft").assertDoesNotExist()
    composeRule.onNodeWithText("Other agent draft").assertDoesNotExist()
    composeRule.onNodeWithText("Unverified draft").assertDoesNotExist()
    composeRule.onNodeWithText("Queued follow-up draft").assertDoesNotExist()
    composeRule.onNodeWithText("Existing conversation draft").assertDoesNotExist()
    composeRule.onNodeWithText("Queued conversation").assertIsDisplayed()
    composeRule.onNodeWithText("Saved conversation").assertIsDisplayed()
    composeRule.runOnIdle {
      assertEquals(listOf(owner.sessionKey), selectedSessions)
      assertEquals("Plan the weekend", model.chatComposerState.textDrafts[owner])
      assertEquals("Existing conversation draft", model.chatComposerState.textDrafts[owner.copy(sessionKey = saved.key)])
      displayedSessions.value = listOf(queued)
      model.chatComposerState.addAttachments(fileOwner, listOf(PendingAttachment(id = "packing", fileName = "packing.txt", mimeType = "text/plain", base64 = "ZmlsZQ==")))
    }
    awaitDraft("packing.txt")
    composeRule.onNodeWithText("packing.txt").assertIsDisplayed().performClick()
    composeRule.onNodeWithText("Saved conversation").assertDoesNotExist()
    composeRule.onNodeWithText("Existing conversation draft").assertDoesNotExist()
    composeRule.runOnIdle {
      assertEquals(listOf(owner.sessionKey, fileOwner.sessionKey), selectedSessions)
      assertEquals("Existing conversation draft", model.chatComposerState.textDrafts[owner.copy(sessionKey = saved.key)])
      model.chatComposerState.textDrafts[owner] = ""
    }
    composeRule.onNodeWithText("Plan the weekend").assertDoesNotExist()
    composeRule.onNodeWithText("packing.txt").assertIsDisplayed()
    composeRule.runOnIdle { prefs.gatewayRegistry.setActive("gateway-b") }
    awaitDraft("Other gateway draft")
    composeRule.onNodeWithText("Other gateway draft").assertIsDisplayed()
    composeRule.onNodeWithText("packing.txt").assertDoesNotExist()
  }

  @Test
  fun draftOnlyRowsDoNotOfferServerSessionActions() {
    prefs.gatewayRegistry.upsert(GatewayRegistryEntry(stableId = "gateway-a", kind = GatewayRegistryEntryKind.MANUAL, name = "Gateway"))
    prefs.gatewayRegistry.setActive("gateway-a")
    val owner = ChatComposerOwner("gateway-a", "main", "agent:main:android-draft")
    runBlocking {
      ReflectionHelpers.getField<ChatCommandOutbox>(runtime, "chatCommandOutbox").rememberChatOrigin(owner.sessionKey, "agent:main:main")
    }
    model.chatComposerState.textDrafts[owner] = "Plan the weekend"
    val saved = ChatSessionEntry(key = "agent:main:saved", sessionId = "saved-session", updatedAtMs = 10, displayName = "Saved conversation")
    val queued = ChatSessionEntry(key = "agent:main:android-queued", updatedAtMs = 20, localFallbackTitle = "Queued conversation")
    showSidebar(sessions = listOf(saved, queued))
    queueChat(queued)
    awaitDraft("Plan the weekend")
    composeRule.onNodeWithText("Plan the weekend").assert(SemanticsMatcher.keyNotDefined(SemanticsActions.OnLongClick)).performClick()
    composeRule.onNodeWithText("Saved conversation").assert(SemanticsMatcher.keyIsDefined(SemanticsActions.OnLongClick))
    composeRule.onNodeWithText("Queued conversation").assert(SemanticsMatcher.keyIsDefined(SemanticsActions.OnLongClick))
    composeRule.runOnIdle { assertEquals(listOf(owner.sessionKey), selectedSessions) }
    composeRule.runOnIdle {
      displayedSessions.value = listOf(saved, queued, ChatSessionEntry(key = owner.sessionKey, ownerAgentId = owner.agentId, updatedAtMs = null, thinkingLevel = "off"))
    }
    composeRule
      .onNodeWithText("Plan the weekend")
      .assertIsDisplayed()
      .assert(SemanticsMatcher.keyNotDefined(SemanticsActions.OnLongClick))
      .performClick()
    composeRule.onNodeWithText(owner.sessionKey).assertDoesNotExist()
    composeRule.onNodeWithText("Queued conversation").assert(SemanticsMatcher.keyIsDefined(SemanticsActions.OnLongClick))
    composeRule.runOnIdle {
      assertEquals(listOf(owner.sessionKey, owner.sessionKey), selectedSessions)
      assertEquals("Plan the weekend", model.chatComposerState.textDrafts[owner])
      displayedSessions.value = listOf(saved, queued, ChatSessionEntry(key = owner.sessionKey, sessionId = "saved-draft", updatedAtMs = 30, displayName = "Saved draft"))
    }
    composeRule.onNodeWithText("Plan the weekend").assertDoesNotExist()
    composeRule.onNodeWithText("Saved draft").assertIsDisplayed().assert(SemanticsMatcher.keyIsDefined(SemanticsActions.OnLongClick))
  }

  @Test
  fun unavailableOriginStoreKeepsRosterUsableAndDraftRecoverable() {
    prefs.gatewayRegistry.upsert(GatewayRegistryEntry(stableId = "gateway-a", kind = GatewayRegistryEntryKind.MANUAL, name = "Gateway"))
    prefs.gatewayRegistry.setActive("gateway-a")
    val owner = ChatComposerOwner("gateway-a", "main", "agent:main:android-restored")
    val outbox = ReflectionHelpers.getField<ChatCommandOutbox>(runtime, "chatCommandOutbox")
    runBlocking { outbox.rememberChatOrigin(owner.sessionKey, "agent:main:main") }
    model.chatComposerState.textDrafts[owner] = "Recovered draft"
    val attempted = CompletableDeferred<Unit>()
    var unavailable = true
    val failingStore = RoomChatCommandOutbox { error("Origin database unavailable") }
    ReflectionHelpers.setField(
      runtime.chat,
      "commandOutbox",
      object : ChatCommandOutbox by outbox {
        override fun localChatKeys(candidates: Set<String>) = (if (unavailable) failingStore else outbox).localChatKeys(candidates).onCompletion { attempted.complete(Unit) }
      },
    )
    val saved = ChatSessionEntry(key = "agent:main:saved", sessionId = "saved-session", updatedAtMs = 10, displayName = "Saved conversation")
    showSidebar(sessions = listOf(saved))
    composeRule.waitUntil(timeoutMillis = 5_000) { attempted.isCompleted }
    composeRule.onNodeWithText("Saved conversation").assertIsDisplayed().performClick()
    composeRule.runOnIdle {
      assertEquals(listOf(saved.key), selectedSessions)
      assertEquals("Recovered draft", model.chatComposerState.textDrafts[owner])
      unavailable = false
      sidebarVisible.value = false
    }
    composeRule.runOnIdle { sidebarVisible.value = true }
    awaitDraft("Recovered draft")
    composeRule.onNodeWithText("Recovered draft").assertIsDisplayed().performClick()
    composeRule.runOnIdle { assertEquals(listOf(saved.key, owner.sessionKey), selectedSessions) }
  }

  @Test
  fun childSessionsOpenFromTheirParentsDisclosure() {
    val parent = ChatSessionEntry(key = "agent:main:dashboard:release", displayName = "Release planning", updatedAtMs = 50, lastActivityAt = 50)
    val child =
      ChatSessionEntry(
        key = "agent:main:subagent:changelog",
        displayName = "Draft changelog",
        updatedAtMs = 90,
        lastActivityAt = 90,
        parentSessionKey = parent.key,
        status = "running",
        hasActiveRun = true,
      )
    val other = ChatSessionEntry(key = "agent:main:dashboard:notes", displayName = "Product notes", updatedAtMs = 40, lastActivityAt = 40)
    showSidebar(sessions = listOf(parent, child, other), activeSessionKey = other.key)
    composeRule.onNodeWithText("Release planning").assertIsDisplayed()
    composeRule.onNodeWithText("Product notes").assertIsDisplayed()
    composeRule.onNodeWithText("Draft changelog").assertDoesNotExist()
    val toggle = composeRule.onNodeWithTag("sidebar-session-children-toggle")
    toggle.assert(SemanticsMatcher.expectValue(SemanticsProperties.ContentDescription, listOf("Expand child sessions")))
    // The collapsed parent still shows that its child is working.
    composeRule.onNodeWithText("Release planning").assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "Working"))
    capture("child-sessions-collapsed")

    toggle.performClick()
    toggle.assert(SemanticsMatcher.expectValue(SemanticsProperties.ContentDescription, listOf("Collapse child sessions")))
    val childRow = composeRule.onNodeWithText("Draft changelog").assertIsDisplayed()

    // Unmerged titles report the text position rather than the full-width row.
    fun title(text: String) = composeRule.onNodeWithText(text, useUnmergedTree = true).fetchSemanticsNode().positionInRoot
    assertTrue("The child sits below its parent", title("Draft changelog").y > title("Release planning").y)
    assertTrue("The child is indented", title("Draft changelog").x > title("Release planning").x)
    assertTrue("Product notes follows the parent's children", title("Product notes").y > title("Draft changelog").y)
    capture("child-sessions-expanded")
    childRow.performClick()
    composeRule.runOnIdle { assertEquals(listOf(child.key), selectedSessions) }

    toggle.performClick()
    composeRule.onNodeWithText("Draft changelog").assertDoesNotExist()
  }

  @Test
  fun anOpenChildSessionKeepsItsParentExpanded() {
    val parent = ChatSessionEntry(key = "agent:main:dashboard:release", displayName = "Release planning", updatedAtMs = 50, lastActivityAt = 50)
    val child =
      ChatSessionEntry(
        key = "agent:main:subagent:changelog",
        displayName = "Draft changelog",
        updatedAtMs = 90,
        lastActivityAt = 90,
        parentSessionKey = parent.key,
      )
    showSidebar(sessions = listOf(parent, child), activeSessionKey = child.key)

    composeRule.onNodeWithText("Draft changelog").assertIsDisplayed()
    composeRule.onNodeWithTag("sidebar-session-children-toggle").performClick()
    composeRule.onNodeWithText("Draft changelog").assertDoesNotExist()
  }

  private fun sidebarRow(label: String) = composeRule.onNode(hasText(label) and hasAnyAncestor(hasTestTag("sidebar-drawer")))

  private fun assertDefaultRows() {
    val rows =
      listOf("Home", "Sessions", "Automations", "Usage", "More").map {
        sidebarRow(it)
          .assertIsDisplayed()
          .fetchSemanticsNode()
          .positionInRoot.y
      }
    assertTrue("Default pages follow Home and precede More", rows.zipWithNext().all { (a, b) -> a < b })
    sidebarRow("Settings").assertDoesNotExist()
  }

  private fun newPrefs() = SecurePrefs(app, app.getSharedPreferences("sidebar-reorder-secure", Context.MODE_PRIVATE))

  private fun showSidebar(
    sessions: List<ChatSessionEntry> = emptyList(),
    activeSessionKey: String = "agent:main:test",
  ) {
    displayedSessions.value = sessions
    composeRule.setContent {
      if (mounted.value) {
        ClawDesignTheme {
          OpenClawSidebar(
            viewModel = model,
            agents = emptyList(),
            selectedAgentId = "main",
            sessions = displayedSessions.value,
            activeSessionKey = activeSessionKey,
            activeDestination = SidebarDestination.Home,
            connection = GatewayConnectionDisplay(false, "Offline", null),
            visible = sidebarVisible.value,
            onClose = {},
            onOpenSessionActions = {},
            onNewSession = {},
            onOpenSearch = {},
            onSelectAgent = {},
            onSelectSession = { selectedSessions += it.key },
            onSelectCatalogSession = {},
            onCreateCatalogSession = {},
            onSelectDestination = { selections += it },
          )
        }
      }
    }
  }

  private fun queueChat(session: ChatSessionEntry) {
    runBlocking {
      val outbox = ReflectionHelpers.getField<ChatCommandOutbox>(runtime, "chatCommandOutbox")
      outbox.rememberChatOrigin(session.key, "agent:main:main")
      val gatewayId = AndroidScreenshotFixture.gatewayId
      outbox.enqueue(gatewayId, session.key, "Queued conversation", "off", System.currentTimeMillis(), ownerAgentId = "main")
      ReflectionHelpers.getField<MutableStateFlow<List<ChatOutboxItem>>>(runtime.chat, "_outboxItems").value = outbox.load(gatewayId)
    }
    composeRule.waitUntil(timeoutMillis = 5_000) { model.chatOutboxItems.value.any { it.sessionKey == session.key } }
  }

  private fun awaitDraft(text: String) {
    composeRule.waitUntil(timeoutMillis = 5_000) { composeRule.onAllNodesWithText(text).fetchSemanticsNodes().size == 1 }
  }

  private fun page(label: String) = composeRule.onNode(hasText(label) and hasAnyAncestor(hasTestTag("sidebar-pages-sheet")))

  private fun assertPersisted(vararg pages: String) {
    composeRule.runOnIdle {
      assertEquals(pages.toList(), newPrefs().sidebarPages.value)
      assertEquals(pages.toList(), model.sidebarPages.value)
    }
  }

  private fun capture(name: String) {
    val outputPath = System.getenv("OPENCLAW_SIDEBAR_PROOF_DIR") ?: return
    val directory = File(outputPath).apply { mkdirs() }
    val root = composeRule.onRoot()
    File(directory, "$name.png").outputStream().use {
      check(root.captureToImage().asAndroidBitmap().compress(Bitmap.CompressFormat.PNG, 100, it))
    }
    File(directory, "$name-semantics.txt").writeText(root.printToString())
  }
}
