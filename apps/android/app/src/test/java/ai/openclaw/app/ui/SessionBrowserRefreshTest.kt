package ai.openclaw.app.ui

import ai.openclaw.app.AndroidScreenshotFixture
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NodeApp
import ai.openclaw.app.NodeRuntime
import ai.openclaw.app.NodeRuntimeMode
import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.closeNodeRuntimeTestFixture
import ai.openclaw.app.drainWithMainLooper
import ai.openclaw.app.gateway.GatewayRegistryEntry
import ai.openclaw.app.gateway.GatewayRegistryEntryKind
import ai.openclaw.app.gateway.GatewayRequestOutcomeUnknown
import ai.openclaw.app.ui.design.ClawDesignTheme
import android.content.Context
import android.os.Looper
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasScrollToNodeAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performTextInput
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.job
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.util.ReflectionHelpers
import java.time.Duration
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class SessionBrowserRefreshTest {
  @get:Rule val compose = createComposeRule()

  // Reads settle off the UI thread; wait for the rendered state instead of racing it.
  private fun shows(text: String) {
    compose.waitUntil(5_000) { compose.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty() }
  }

  @Test
  fun archivedQueryRetainsOnlyItsOwnAcceptedPageAndReadsOncePerChange() {
    val app = RuntimeEnvironment.getApplication() as NodeApp
    val prefs = SecurePrefs(app, app.getSharedPreferences("archive-refresh-${UUID.randomUUID()}", Context.MODE_PRIVATE))
    val gateway = AndroidScreenshotFixture.gatewayId
    prefs.gatewayRegistry.upsert(GatewayRegistryEntry(gateway, GatewayRegistryEntryKind.MANUAL, gateway))
    prefs.gatewayRegistry.setActive(gateway)
    val runtime = NodeRuntime(app, prefs, NodeRuntimeMode.ScreenshotFixture)
    val models = ViewModelStore()
    val mounted = mutableStateOf(true)
    val query = mutableStateOf("")
    val activeResponse = CompletableDeferred<String>()
    val failedResponse = CompletableDeferred<String>()
    val supersededResponse = CompletableDeferred<String>()
    val emptyResponse = CompletableDeferred<String>()
    val scopedReads = AtomicInteger()
    val widenedRead = CompletableDeferred<Unit>()
    try {
      drainWithMainLooper {
        runtime.chat.sessions.first { it.isNotEmpty() }
        // The screenshot history bootstrap awaits a health-driven roster refresh after publishing its rows.
        val chatScope = ReflectionHelpers.getField<CoroutineScope>(runtime.chat, "scope")
        val startupReads =
          chatScope.coroutineContext.job.children
            .filterIsInstance<Deferred<*>>()
            .toList()
        withTimeout(5_000) { startupReads.joinAll() }
      }
      val original = ReflectionHelpers.getField<suspend (String, String?) -> String>(runtime.chat, "requestGateway")
      val request: suspend (String, String?) -> String = { method, params ->
        if (method != "sessions.list") {
          original(method, params)
        } else if (Json.parseToJsonElement(requireNotNull(params)).jsonObject["archived"] == JsonPrimitive(true)) {
          when (scopedReads.incrementAndGet()) {
            1, 5 -> """{"sessions":[{"key":"ledger","archived":true}]}"""
            2 -> failedResponse.await()
            3 -> supersededResponse.await()
            4 -> emptyResponse.await()
            else -> throw GatewayRequestOutcomeUnknown("request timeout")
          }
        } else {
          val page = Json.parseToJsonElement(requireNotNull(params)).jsonObject
          when {
            page["offset"] == JsonPrimitive(1) -> {
              """{"sessions":[{"key":"second"}],"totalCount":2}"""
            }

            page["limit"] == JsonPrimitive(2) -> {
              widenedRead.complete(Unit)
              activeResponse.await()
            }

            else -> {
              """{"sessions":[{"key":"first"}],"totalCount":2}"""
            }
          }
        }
      }
      val boundRequest: suspend (String, String, String?) -> String = { _, method, params -> request(method, params) }
      ReflectionHelpers.setField(runtime.chat, "requestGateway", request)
      ReflectionHelpers.setField(runtime.chat, "requestGatewayForGateway", boundRequest)
      val model = MainViewModel(app, prefs, SavedStateHandle())
      models.put("archive-refresh", model)
      ReflectionHelpers.getField<MutableStateFlow<NodeRuntime?>>(model, "runtimeRef").value = runtime
      // Bind the live runtime state before mounting; the test counts subsequent wire reads.
      runtime.chat.refreshSessions(limit = 1)
      drainWithMainLooper {
        model.chatSessions.first { rows -> rows.any { it.key == "first" } }
        withTimeout(5_000) {
          model.isConnected.first { it == runtime.gatewayConnectionDisplay.value.isConnected }
          model.gatewayCatalogRevision.first { it == runtime.gatewayCatalogRevision.value }
          model.sessionBrowserRevision.first { it == runtime.chat.sessionBrowserRevision.value }
          combine(model.chatSessionOwnerAgentId, model.gatewayDefaultAgentId) { owner, fallback -> owner ?: fallback }
            .first { it == (runtime.chat.sessionOwnerAgentId.value ?: runtime.gatewayDefaultAgentId.value) }
        }
      }
      compose.setContent {
        if (mounted.value) {
          val state = rememberSessionBrowserSearchState(model, model.chatSessions.collectAsState().value, query.value, archived = true)
          BasicText("${state.entries.joinToString { it.key }}:${state.loading}")
        }
      }
      shows("ledger:false")

      drainWithMainLooper { assertTrue(runtime.chat.loadMoreSessions()) }
      drainWithMainLooper { model.chatSessions.first { rows -> rows.any { it.key == "second" } } }
      compose.waitForIdle()
      assertEquals(1, scopedReads.get())

      fun event(
        name: String,
        payload: String,
      ) {
        val before = model.sessionBrowserRevision.value
        runtime.chat.handleGatewayEvent(name, payload)
        drainWithMainLooper { withTimeout(5_000) { model.sessionBrowserRevision.first { it > before } } }
        compose.waitForIdle()
      }

      fun preferenceChange() = event("users.prefs.changed", """{"keys":["ui.railShortcuts"]}""")
      preferenceChange()
      drainWithMainLooper { withTimeout(5_000) { widenedRead.await() } }
      assertEquals(2, scopedReads.get())
      shows("ledger:true")
      // Release only the changed ACTIVE page. A second archive request would overtake the first.
      activeResponse.complete("""{"sessions":[{"key":"new-pin","pinned":true}]}""")
      drainWithMainLooper { withTimeout(5_000) { model.chatSessions.first { rows -> rows.any { it.key == "new-pin" } } } }
      compose.waitForIdle()
      assertEquals(2, scopedReads.get())
      compose.runOnIdle { failedResponse.completeExceptionally(GatewayRequestOutcomeUnknown("request timeout")) }
      shows("ledger:false")
      // An ordinary row event starts a real read; an off-window delete supersedes it while held.
      event("sessions.changed", """{"agentId":"main","session":{"key":"new-pin","label":"Changed"}}""")
      assertEquals(3, scopedReads.get())
      event("sessions.changed", """{"agentId":"main","sessionKey":"ledger","reason":"delete"}""")
      assertEquals(4, scopedReads.get())
      compose.runOnIdle { supersededResponse.complete("""{"sessions":[{"key":"stale","archived":true}]}""") }
      shows("ledger:true")
      compose.runOnIdle { emptyResponse.complete("""{"sessions":[]}""") }
      shows(":false")
      preferenceChange()
      shows("ledger:false")
      compose.runOnIdle { query.value = "different scope" }
      shows(":true")
      shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(250))
      compose.mainClock.advanceTimeBy(250)
      shows(":false")
      assertEquals(6, scopedReads.get())
    } finally {
      activeResponse.complete("""{"sessions":[]}""")
      failedResponse.complete("""{"sessions":[]}""")
      supersededResponse.complete("""{"sessions":[]}""")
      emptyResponse.complete("""{"sessions":[]}""")
      compose.runOnIdle { mounted.value = false }
      try {
        models.clear()
      } finally {
        closeNodeRuntimeTestFixture(runtime)
      }
    }
  }

  private class ArchiveGateway(
    count: Int,
  ) {
    val threads = CopyOnWriteArrayList((1..count).toList())
    val reads = CopyOnWriteArrayList<JsonObject>()
    val activeReads = CopyOnWriteArrayList<JsonObject>()

    @Volatile var beforeAnswer: suspend (JsonObject) -> Unit = {}

    @Volatile var cursorAdvances = true

    @Volatile var withholdsRows = false

    /** Answers this offset with its rows and hasMore, but an explicit null cursor. */
    @Volatile var nullCursorAtOffset: Int? = null

    val windows get() = reads.map { it.int("offset") to it.int("limit") }

    suspend fun answer(params: JsonObject): String {
      if (params["archived"] != JsonPrimitive(true)) {
        activeReads.add(params)
        return if (params.int("offset") == 1) {
          """{"sessions":[{"key":"second"}],"totalCount":2}"""
        } else {
          """{"sessions":[{"key":"first"}],"totalCount":2}"""
        }
      }
      val offset = params.int("offset") ?: 0
      val search = params["search"]?.jsonPrimitive?.content.orEmpty()
      val matches = threads.filter { "Thread $it".contains(search, ignoreCase = true) || "agent:main:archived-$it".contains(search, ignoreCase = true) }
      val page = if (withholdsRows) emptyList() else matches.drop(offset).take(requireNotNull(params.int("limit")))
      val end = offset + page.size
      val hasMore = end < matches.size
      val rows = page.joinToString { """{"key":"agent:main:archived-$it","label":"Thread $it","archived":true,"updatedAt":${1_700_000_000_000 - it}}""" }
      val nextOffset = (if (cursorAdvances) end else offset).takeIf { hasMore && offset != nullCursorAtOffset }
      val response = """{"sessions":[$rows],"totalCount":${matches.size},"hasMore":$hasMore,"nextOffset":$nextOffset}"""
      reads.add(params)
      beforeAnswer(params)
      return response
    }

    private fun JsonObject.int(field: String): Int? = this[field]?.jsonPrimitive?.int
  }

  private fun withArchivedThreads(
    gateway: ArchiveGateway,
    initialText: String = "Thread 1",
    block: (NodeRuntime, MainViewModel) -> Unit,
  ) {
    val app = RuntimeEnvironment.getApplication() as NodeApp
    val prefs = SecurePrefs(app, app.getSharedPreferences("archive-paging-${UUID.randomUUID()}", Context.MODE_PRIVATE))
    val gatewayId = AndroidScreenshotFixture.gatewayId
    prefs.gatewayRegistry.upsert(GatewayRegistryEntry(gatewayId, GatewayRegistryEntryKind.MANUAL, gatewayId))
    prefs.gatewayRegistry.setActive(gatewayId)
    val runtime = NodeRuntime(app, prefs, NodeRuntimeMode.ScreenshotFixture)
    val models = ViewModelStore()
    val mounted = mutableStateOf(true)
    try {
      drainWithMainLooper {
        runtime.chat.sessions.first { it.isNotEmpty() }
        val chatScope = ReflectionHelpers.getField<CoroutineScope>(runtime.chat, "scope")
        val startupReads =
          chatScope.coroutineContext.job.children
            .filterIsInstance<Deferred<*>>()
            .toList()
        withTimeout(5_000) { startupReads.joinAll() }
      }
      val original = ReflectionHelpers.getField<suspend (String, String?) -> String>(runtime.chat, "requestGateway")
      val request: suspend (String, String?) -> String = { method, params ->
        if (method == "sessions.list") gateway.answer(Json.parseToJsonElement(requireNotNull(params)).jsonObject) else original(method, params)
      }
      val boundRequest: suspend (String, String, String?) -> String = { _, method, params -> request(method, params) }
      ReflectionHelpers.setField(runtime.chat, "requestGateway", request)
      ReflectionHelpers.setField(runtime.chat, "requestGatewayForGateway", boundRequest)
      val model = MainViewModel(app, prefs, SavedStateHandle())
      models.put("archive-paging", model)
      ReflectionHelpers.getField<MutableStateFlow<NodeRuntime?>>(model, "runtimeRef").value = runtime
      runtime.chat.refreshSessions(limit = 1)
      drainWithMainLooper {
        withTimeout(5_000) {
          model.chatSessions.first { rows -> rows.any { it.key == "first" } }
          model.isConnected.first { it == runtime.gatewayConnectionDisplay.value.isConnected }
          model.gatewayCatalogRevision.first { it == runtime.gatewayCatalogRevision.value }
          model.sessionBrowserRevision.first { it == runtime.chat.sessionBrowserRevision.value }
          combine(model.chatSessionOwnerAgentId, model.gatewayDefaultAgentId) { owner, fallback -> owner ?: fallback }
            .first { it == (runtime.chat.sessionOwnerAgentId.value ?: runtime.gatewayDefaultAgentId.value) }
        }
      }
      compose.setContent {
        if (mounted.value) {
          ClawDesignTheme(dark = false) {
            SessionsScreen(model, showSidebarButton = false, onOpenSidebar = {}, onOpenChat = {})
          }
        }
      }
      compose.onNodeWithText("Archived").performClick()
      shows(initialText)
      block(runtime, model)
    } finally {
      gateway.beforeAnswer = {}
      compose.runOnIdle { mounted.value = false }
      try {
        models.clear()
      } finally {
        closeNodeRuntimeTestFixture(runtime)
      }
    }
  }

  private fun scrollTo(text: String) {
    compose.onNode(hasScrollToNodeAction()).performScrollToNode(hasText(text))
  }

  private fun tap(text: String) {
    scrollTo(text)
    compose.onNodeWithText(text).assertIsEnabled().performClick()
  }

  private fun waitUntilListed(text: String) {
    compose.waitUntil(5_000) { runCatching { scrollTo(text) }.isSuccess }
  }

  private fun waitForReads(
    gateway: ArchiveGateway,
    count: Int,
  ) {
    compose.waitUntil(5_000) {
      compose.waitForIdle()
      gateway.reads.size == count
    }
  }

  private fun assertNotListed(text: String) {
    val list = compose.onNode(hasScrollToNodeAction()).assertExists()
    val missing = assertThrows(text, AssertionError::class.java) { list.performScrollToNode(hasText(text)) }
    assertTrue(missing.message, missing.message.orEmpty().startsWith("No node found that matches"))
  }

  private fun firstListedThread(): String {
    fun titleOf(texts: List<CharSequence>?) = texts.orEmpty().map { it.toString() }.firstOrNull(Regex("Thread \\d+")::matches)
    compose.onNode(hasScrollToNodeAction()).performScrollToIndex(0)
    val rows = compose.onAllNodes(SemanticsMatcher("has a thread title") { titleOf(it.config.getOrNull(SemanticsProperties.Text)) != null })
    val first = rows.fetchSemanticsNodes().minBy { it.boundsInRoot.top }
    return requireNotNull(titleOf(first.config[SemanticsProperties.Text]))
  }

  private fun refreshArchive(runtime: NodeRuntime) {
    runtime.chat.handleGatewayEvent("users.prefs.changed", """{"keys":["ui.railShortcuts"]}""")
  }

  @Test
  fun archivedThreadsLoadPastTheFirstPage() {
    val gateway = ArchiveGateway(201)
    withArchivedThreads(gateway) { _, _ ->
      shows("Sorting loaded threads only")
      scrollTo("Thread 200")
      assertNotListed("Thread 201")
      tap("Load more sessions")
      compose.waitUntil(5_000) { gateway.reads.size == 2 }
      compose.waitUntil(5_000) { runCatching { scrollTo("Thread 201") }.isSuccess }
      assertNotListed("Load more sessions")
      assertNotListed("Sorting loaded threads only")
      assertEquals(listOf(null to 200, 200 to 200), gateway.windows)
    }
  }

  @Test
  fun exactlyOneArchivedPageHasNoContinuation() {
    val gateway = ArchiveGateway(200)
    withArchivedThreads(gateway) { _, _ ->
      scrollTo("Thread 200")
      assertNotListed("Load more sessions")
      assertNotListed("Sorting loaded threads only")
      assertEquals(listOf(null to 200), gateway.windows)
    }
  }

  @Test
  fun archivedCursorThatCannotAdvanceOffersOneRereadPerTap() {
    val gateway = ArchiveGateway(201)
    gateway.cursorAdvances = false
    withArchivedThreads(gateway) { _, _ ->
      shows("Sorting loaded threads only")
      scrollTo("The Gateway returned an incomplete list. Try again.")
      assertNotListed("Load more sessions")
      assertEquals(listOf(null to 200), gateway.windows)
      gateway.cursorAdvances = true
      tap("Retry")
      compose.waitUntil(5_000) { runCatching { scrollTo("Load more sessions") }.isSuccess }
      assertEquals(listOf(null to 200, null to 200), gateway.windows)
    }
  }

  @Test
  fun failedArchivedPageKeepsLoadedThreadsAndRetriesItsOffset() {
    val gateway = ArchiveGateway(401)
    withArchivedThreads(gateway) { _, model ->
      fun failsWith(
        message: String,
        action: String,
      ) {
        val reads = gateway.reads.size
        tap(action)
        waitForReads(gateway, reads + 1)
        waitUntilListed(message)
        scrollTo("Thread 200")
        assertNotListed("Thread 201")
        assertNotListed("Load more sessions")
      }
      gateway.beforeAnswer = { throw GatewayRequestOutcomeUnknown("request timeout") }
      failsWith("Could not load more sessions. Try again.", action = "Load more sessions")
      gateway.beforeAnswer = {}
      gateway.withholdsRows = true
      failsWith("The Gateway returned an incomplete list. Try again.", action = "Retry")
      gateway.withholdsRows = false
      gateway.cursorAdvances = false
      failsWith("The Gateway returned an incomplete list. Try again.", action = "Retry")
      gateway.cursorAdvances = true
      val activeReads = gateway.activeReads.size
      val revision = model.sessionBrowserRevision.value
      tap("Retry")
      compose.waitUntil(5_000) { runCatching { scrollTo("Thread 201") }.isSuccess }
      assertNotListed("Retry")
      assertEquals(listOf(null to 200) + List(4) { 200 to 200 }, gateway.windows)
      assertEquals(activeReads, gateway.activeReads.size)
      assertEquals(revision, model.sessionBrowserRevision.value)
    }
  }

  @Test
  fun archivedPageWithANullCursorKeepsLoadedThreadsAndRetriesItsOffset() {
    val gateway = ArchiveGateway(401)
    withArchivedThreads(gateway) { _, _ ->
      gateway.nullCursorAtOffset = 200
      for (action in listOf("Load more sessions", "Retry")) {
        val reads = gateway.reads.size
        tap(action)
        waitForReads(gateway, reads + 1)
        waitUntilListed("The Gateway returned an incomplete list. Try again.")
        scrollTo("Thread 200")
        assertNotListed("Thread 201")
        assertNotListed("Load more sessions")
      }
      gateway.nullCursorAtOffset = null
      tap("Retry")
      waitUntilListed("Thread 400")
      scrollTo("Load more sessions")
      assertNotListed("Retry")
      assertEquals(listOf(null to 200) + List(3) { 200 to 200 }, gateway.windows)
    }
  }

  @Test
  fun archiveRefreshWithANullCursorOnALaterPageKeepsEveryLoadedThread() {
    val gateway = ArchiveGateway(402)
    withArchivedThreads(gateway) { runtime, _ ->
      tap("Load more sessions")
      waitUntilListed("Thread 400")
      // The refreshed pages differ from the loaded window, so accepting either one is visible.
      gateway.threads.remove(7)
      gateway.nullCursorAtOffset = 200
      refreshArchive(runtime)
      waitForReads(gateway, 4)
      waitUntilListed("The Gateway returned an incomplete list. Try again.")
      scrollTo("Thread 7")
      scrollTo("Thread 400")
      assertNotListed("Thread 401")
      assertNotListed("Load more sessions")

      gateway.nullCursorAtOffset = null
      tap("Retry")
      waitUntilListed("Thread 401")
      assertNotListed("Thread 7")
      assertNotListed("Retry")
      scrollTo("Load more sessions")
      assertEquals(
        listOf(null to 200, 200 to 200, null to 200, 200 to 200, null to 200, 200 to 200),
        gateway.windows,
      )
    }
  }

  @Test
  fun archiveRefreshSupersedesAPendingPageAndRereadsTheLoadedPagesAtomically() {
    val gateway = ArchiveGateway(401)
    withArchivedThreads(gateway) { runtime, _ ->
      tap("Load more sessions")
      compose.waitUntil(5_000) { runCatching { scrollTo("Thread 400") }.isSuccess }
      val heldPage = CompletableDeferred<Unit>()
      gateway.beforeAnswer = { heldPage.await() }
      scrollTo("Load more sessions")
      val click =
        requireNotNull(
          compose
            .onNodeWithText("Load more sessions")
            .fetchSemanticsNode()
            .config[SemanticsActions.OnClick]
            .action,
        )
      compose.runOnIdle { repeat(2) { click() } }
      compose.waitForIdle()
      compose.waitUntil(5_000) { gateway.reads.size == 3 }
      scrollTo("Loading")
      compose.onNodeWithText("Loading").assertIsNotEnabled()

      gateway.threads.remove(7)
      val secondPage = CompletableDeferred<Unit>()
      gateway.beforeAnswer = {
        if (it["offset"] == JsonPrimitive(200)) {
          secondPage.await()
          throw GatewayRequestOutcomeUnknown("request timeout")
        }
      }
      refreshArchive(runtime)
      waitForReads(gateway, 5)
      scrollTo("Thread 7")
      scrollTo("Thread 400")
      secondPage.complete(Unit)
      waitUntilListed("Check the Gateway connection and try again.")
      heldPage.complete(Unit)
      compose.waitForIdle()
      assertNotListed("Thread 401")
      assertNotListed("Load more sessions")
      scrollTo("Thread 7")
      scrollTo("Thread 400")

      gateway.beforeAnswer = {}
      tap("Retry")
      compose.waitUntil(5_000) { runCatching { scrollTo("Thread 401") }.isSuccess }
      assertNotListed("Thread 7")
      assertNotListed("Load more sessions")
      assertEquals(
        listOf(null to 200, 200 to 200, 400 to 200, null to 200, 200 to 200, null to 200, 200 to 200),
        gateway.windows,
      )
    }
  }

  @Test
  fun lateArchivedResultsCannotReplaceTheRefreshedWindow() {
    val gateway = ArchiveGateway(401)
    val latePage = CompletableDeferred<Unit>()
    val lateReread = CompletableDeferred<Unit>()
    val lateFirstPage = CompletableDeferred<Unit>()
    withArchivedThreads(gateway) { runtime, _ ->
      try {
        gateway.beforeAnswer = { withContext(NonCancellable) { latePage.await() } }
        tap("Load more sessions")
        waitForReads(gateway, 2)
        gateway.threads.remove(7)
        gateway.beforeAnswer = {}
        refreshArchive(runtime)
        waitUntilListed("Thread 201")
        latePage.complete(Unit)
        compose.waitForIdle()
        assertNotListed("Thread 202")
        assertNotListed("Thread 7")

        gateway.beforeAnswer = { withContext(NonCancellable) { lateReread.await() } }
        refreshArchive(runtime)
        waitForReads(gateway, 4)
        gateway.threads.remove(8)
        gateway.beforeAnswer = {}
        refreshArchive(runtime)
        waitUntilListed("Thread 202")
        lateReread.complete(Unit)
        compose.waitForIdle()
        assertNotListed("Thread 8")
        scrollTo("Thread 202")

        tap("Load more sessions")
        waitUntilListed("Thread 401")
        assertNotListed("Load more sessions")

        gateway.beforeAnswer = { withContext(NonCancellable) { lateFirstPage.await() } }
        refreshArchive(runtime)
        waitForReads(gateway, 7)
        gateway.threads.remove(9)
        gateway.beforeAnswer = {}
        refreshArchive(runtime)
        compose.waitUntil(5_000) { runCatching { assertNotListed("Thread 9") }.isSuccess }
        lateFirstPage.complete(Unit)
        compose.waitForIdle()
        assertNotListed("Thread 9")
        scrollTo("Thread 401")
        assertNotListed("Retry")
        assertEquals(
          listOf(null to 200, 200 to 200, null to 200, null to 200, null to 200, 200 to 200, null to 200, null to 200, 200 to 200),
          gateway.windows,
        )
      } finally {
        latePage.complete(Unit)
        lateReread.complete(Unit)
        lateFirstPage.complete(Unit)
      }
    }
  }

  @Test
  fun oldestFirstSortsOnlyTheLoadedArchivedThreads() {
    withArchivedThreads(ArchiveGateway(201)) { _, _ ->
      assertEquals("Thread 1", firstListedThread())
      tap("Sort: Newest first")
      tap("Oldest first")
      shows("Sorting loaded threads only")
      assertEquals("Thread 200", firstListedThread())
      tap("Load more sessions")
      waitUntilListed("Thread 201")
      assertEquals("Thread 201", firstListedThread())
      assertNotListed("Sorting loaded threads only")
    }
  }

  @Test
  fun archivedSearchFindsAThreadBeyondTheLoadedPage() {
    val gateway = ArchiveGateway(201)
    withArchivedThreads(gateway) { _, _ ->
      assertNotListed("Thread 201")
      scrollTo("Search threads")
      compose.onNode(hasSetTextAction()).performTextInput("archived-201")
      compose.waitForIdle()
      shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(250))
      compose.mainClock.advanceTimeBy(250)
      waitUntilListed("Thread 201")
      assertNotListed("Thread 200")
      assertNotListed("Load more sessions")
      assertEquals(listOf(null to 200, null to 200), gateway.windows)
      assertEquals(JsonPrimitive("archived-201"), gateway.reads.last()["search"])
    }
  }

  @Test
  fun emptyTruncatedArchiveOffersRetryWithoutClaimingThereAreNoThreads() {
    val gateway = ArchiveGateway(1).apply { withholdsRows = true }
    withArchivedThreads(gateway, initialText = "The Gateway returned an incomplete list. Try again.") { _, _ ->
      assertNotListed("Thread 1")
      assertNotListed("No archived threads")
      gateway.withholdsRows = false
      gateway.threads.clear()
      tap("Retry")
      waitUntilListed("No archived threads")
      assertNotListed("Retry")
    }
  }

  @Test
  fun failedRefreshOfAnEmptyArchiveOffersOnlyRetry() {
    val gateway = ArchiveGateway(0)
    withArchivedThreads(gateway, initialText = "No archived threads") { runtime, _ ->
      scrollTo("Start Chat")
      gateway.beforeAnswer = { throw GatewayRequestOutcomeUnknown("request timeout") }
      refreshArchive(runtime)
      waitUntilListed("Threads unavailable")
      assertNotListed("No archived threads")
      assertNotListed("Start Chat")
      compose.onAllNodesWithText("Check the Gateway connection and try again.").assertCountEquals(1)
      compose.onAllNodesWithText("Retry").assertCountEquals(1)
      gateway.beforeAnswer = {}
      tap("Retry")
      waitUntilListed("No archived threads")
      scrollTo("Start Chat")
      assertNotListed("Retry")
    }
  }

  @Test
  fun incompleteUnusableRefreshPreservesLoadedThreadsUntilCompleteRead() {
    val gateway = ArchiveGateway(1)
    withArchivedThreads(gateway) { runtime, _ ->
      waitUntilListed("Thread 1")
      gateway.withholdsRows = true
      refreshArchive(runtime)
      waitUntilListed("The Gateway returned an incomplete list. Try again.")
      waitUntilListed("Thread 1")
      assertNotListed("No archived threads")
      gateway.withholdsRows = false
      gateway.threads.clear()
      tap("Retry")
      waitUntilListed("No archived threads")
      assertNotListed("Thread 1")
      assertNotListed("Retry")
    }
  }

  @Test
  fun archivedPagingStartsOverPerScopeAndLeavesTheActiveRosterAlone() {
    val gateway = ArchiveGateway(201)
    withArchivedThreads(gateway) { runtime, model ->
      tap("Load more sessions")
      compose.waitUntil(5_000) { runCatching { scrollTo("Thread 201") }.isSuccess }
      assertTrue(model.chatSessions.value.none { it.archived == true })
      runtime.chat.refreshSessions(limit = 1)
      drainWithMainLooper { withTimeout(5_000) { runtime.chat.sessionRosterHasMore.first { it } } }
      compose.waitForIdle()
      val archiveReads = gateway.reads.size
      drainWithMainLooper { assertTrue(runtime.chat.loadMoreSessions()) }
      drainWithMainLooper { withTimeout(5_000) { model.chatSessions.first { rows -> rows.any { it.key == "second" } } } }
      compose.waitForIdle()
      assertEquals(archiveReads, gateway.reads.size)
      scrollTo("Thread 201")

      gateway.reads.clear()
      tap("Recent")
      tap("Archived")
      compose.waitUntil(5_000) { runCatching { scrollTo("Load more sessions") }.isSuccess }
      assertEquals(listOf(null to 200), gateway.windows)

      gateway.reads.clear()
      scrollTo("Search threads")
      compose.onNode(hasSetTextAction()).performTextInput("Thread")
      compose.waitForIdle()
      shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(250))
      compose.mainClock.advanceTimeBy(250)
      compose.waitUntil(5_000) { runCatching { scrollTo("Load more sessions") }.isSuccess }
      tap("Load more sessions")
      compose.waitUntil(5_000) { runCatching { scrollTo("Thread 201") }.isSuccess }
      assertEquals(listOf(null to 200, 200 to 200), gateway.windows)
      assertTrue(gateway.reads.all { it["search"] == JsonPrimitive("Thread") })
    }
  }
}
