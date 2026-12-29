package ai.openclaw.app

import ai.openclaw.app.chat.AndroidClientDatabases
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatHistoryPaging
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.ChatToolActivity
import ai.openclaw.app.chat.ChatTranscriptCache
import ai.openclaw.app.gateway.GatewayRegistryEntry
import ai.openclaw.app.gateway.GatewayRegistryEntryKind
import ai.openclaw.app.ui.OpenClawTheme
import ai.openclaw.app.ui.RootScreen
import ai.openclaw.app.ui.ShellNavigation
import ai.openclaw.app.ui.Tab
import ai.openclaw.app.ui.chat.ChatHistoryList
import ai.openclaw.app.ui.chat.ChatReaderScrollController
import ai.openclaw.app.ui.chat.ChatTimeline
import ai.openclaw.app.ui.chat.ChatTimelineItem
import ai.openclaw.app.ui.chat.ChatTimelineTool
import ai.openclaw.app.ui.chat.ChatToolDisclosure
import ai.openclaw.app.ui.chat.PreviousChatReader
import ai.openclaw.app.ui.chat.buildTimeline
import ai.openclaw.app.ui.chat.chatReaderOwnerKey
import ai.openclaw.app.ui.chat.chatTimelineItemKey
import ai.openclaw.app.ui.chat.matchPreviousWork
import ai.openclaw.app.ui.chat.prepareChatHistory
import ai.openclaw.app.ui.chat.provisionalMessageIndex
import ai.openclaw.app.ui.chat.rememberChatReaderScrollController
import ai.openclaw.app.ui.chat.restoreResults
import ai.openclaw.app.ui.chat.retryOlderMessages
import ai.openclaw.app.ui.design.ClawDesignTheme
import android.app.Application
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.LocalSaveableStateRegistry
import androidx.compose.runtime.saveable.SaveableStateRegistry
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.click
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasScrollAction
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeDown
import androidx.compose.ui.unit.dp
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36], application = Application::class, qualifiers = "w360dp-h800dp-mdpi")
class LegacyChatReaderActivityTest {
  @get:Rule
  val composeRule = createEmptyComposeRule()

  private val session = "gateway|scout|agent:scout:reading"
  private lateinit var reader: ChatReaderScrollController

  private fun oldToolGroup(
    vararg open: Boolean,
    offset: Int = 23,
    history: ChatTimeline? = null,
  ): PreviousChatReader {
    val fields =
      listOf(
        true,
        session,
        true,
        "",
        history == null,
        history?.latestUserMessageId != null,
        history?.latestUserMessageId.orEmpty(),
        history?.latestUserMessageVersion != null,
        history?.latestUserMessageVersion.orEmpty(),
        history != null,
        history?.latestContentVersion.orEmpty(),
        "tools:reports",
        offset,
      )
    val flags =
      buildMap {
        put("group", listOf(mutableStateOf(true), mutableStateOf(false)))
        open.forEachIndexed { i, value -> put("result-$i", listOf(mutableStateOf(value))) }
      }
    val saved =
      mapOf(
        "navigation" to listOf(listOf("Chat", "Home", "", "false", "main")),
        "reader" to listOf(mutableStateOf(fields)),
        "visible" to listOf(mapOf("tools:reports" to flags)),
      )
    return checkNotNull(PreviousChatReader.read(SaveableStateRegistry(saved) { true }))
  }

  private fun reportHistory(
    vararg ids: String,
    reply: Int? = null,
    awaitingOutput: Boolean = false,
  ): ChatTimeline {
    val tools =
      ids.map { id ->
        val result = if (awaitingOutput) ChatToolActivity(id, "read", null, null, false) else ChatToolActivity(id, "read", "report", "done", false)
        ChatMessageContent(type = "toolCall", toolActivity = result)
      }
    return prepareChatHistory(
      listOfNotNull(
        ChatMessage(id = "prompt", role = "user", content = listOf(ChatMessageContent(text = "Read reports")), timestampMs = 4L, idempotencyKey = "reports"),
        ChatMessage(id = "source", role = "assistant", content = tools, timestampMs = 5L),
        reply?.let { ChatMessage(id = "reply-$it", role = "assistant", content = listOf(ChatMessageContent(type = "text", text = "Report $it")), timestampMs = 5L + it) },
      ),
      "agent:scout:reading",
      "main",
    ).buildTimeline(0, emptyList(), null)
  }

  @Test
  fun previousResultsReopenWhenLiveHistoryCompletesTheCachedGroup() = checkPreviousResults(recreate = false)

  @Test
  fun previousResultsSurviveRecreationBeforeLiveHistoryArrives() = checkPreviousResults(recreate = true)

  @Test
  fun previousResultsDoNotOpenReplacementCalls() = checkPreviousResults(recreate = false, replaced = true)

  @Test
  fun previousResultsDoNotOpenReplacementCallsAfterRotation() = checkPreviousResults(recreate = true, replaced = true)

  @Test
  fun previousResultsWaitForASecondLiveSnapshot() = checkPreviousResults(recreate = false, delayed = true)

  @Test
  fun manualReadingCancelsPendingResultsAfterTheFirstLiveSnapshot() = checkPreviousResults(recreate = false, delayed = true, manual = true)

  @Test
  fun delayedResultsRestoreTheOffsetInsideTheExpandedGroup() = checkPreviousResults(recreate = false, delayed = true, tall = true)

  @Test
  fun previousResultOffsetSurvivesRotationAfterPartialLivePlacement() = checkPreviousResults(recreate = true, delayed = true, tall = true)

  @Test
  fun rotationPreservesTheVisibleRowAsPendingToolsGrow() = checkPreviousResults(recreate = true, delayed = true, tall = true, growing = true)

  @Test
  fun rotationKeepsThePendingResultOnAnOlderPage() {
    val owner = ChatComposerOwner("gateway", "scout", "agent:scout:reading")
    val full = reportHistory("first", "second", reply = 1)
    val partial = reportHistory("first", reply = 1)
    val reply = (full.items.first() as ChatTimelineItem.Message).message
    val newest = prepareChatHistory(listOf(reply), owner.sessionKey, "main").buildTimeline(0, emptyList(), null)
    val previous = checkNotNull(oldToolGroup(true, true, offset = 173, history = full).forOwner(owner))
    var loads by mutableStateOf(0)

    fun ComponentActivity.showPage(initial: PreviousChatReader?) {
      setContent {
        val paged = initial == null && loads == 0
        val timeline =
          when {
            initial != null -> partial
            paged -> newest
            else -> full
          }
        reader =
          rememberChatReaderScrollController(
            session,
            timeline,
            historyLoading = false,
            olderPagesLoaded = loads,
            onRestoreOlderHistory = if (paged) ({ loads++ }) else null,
            ownerKey = checkNotNull(previous.state.ownerSessionKey),
            previousReader = initial,
          )
        LazyColumn(state = reader.listState, reverseLayout = true, modifier = Modifier.height(if (initial == null) 140.dp else 300.dp)) {
          items(timeline.items, key = ::chatTimelineItemKey) { item ->
            val expanded = item is ChatTimelineItem.ToolActivity && !reader.expandedTools[item]?.openResults.isNullOrEmpty()
            val answer = item is ChatTimelineItem.Message && item.message.id == reply.id
            BasicText(chatTimelineItemKey(item), modifier = Modifier.height(if (expanded || answer) 450.dp else 60.dp))
          }
        }
      }
      advanceFrames()
    }

    var activity = Robolectric.buildActivity(ComponentActivity::class.java).setup()
    try {
      activity.get().showPage(previous)
      assertEquals(0, reader.listState.firstVisibleItemIndex)
      assertEquals(270, reader.listState.firstVisibleItemScrollOffset)
      val saved = Bundle()
      activity.pause().stop().saveInstanceState(saved)
      activity.destroy()
      activity = Robolectric.buildActivity(ComponentActivity::class.java).setup(saved)
      activity.get().showPage(null)
      assertEquals(1, loads)
      val group = full.items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
      assertEquals(setOf("first" to "first", "second" to "second"), checkNotNull(reader.expandedTools[group]).openResults)
      assertEquals(full.items.indexOf(group), reader.listState.firstVisibleItemIndex)
      assertEquals(previous.state.readingOffset, reader.listState.firstVisibleItemScrollOffset)
    } finally {
      activity.pause().stop().destroy()
    }
  }

  private fun checkPreviousResults(
    recreate: Boolean,
    replaced: Boolean = false,
    delayed: Boolean = false,
    manual: Boolean = false,
    tall: Boolean = false,
    growing: Boolean = false,
  ) {
    val owner = ChatComposerOwner("gateway", "scout", "agent:scout:reading")
    val offset = if (tall) 173 else 23
    val group = if (growing) oldToolGroup(true, true, true, offset = offset) else oldToolGroup(true, true, offset = offset)
    val previous = checkNotNull(group.forOwner(owner))

    var cached by mutableStateOf(true)
    var waiting by mutableStateOf(delayed)
    var partial by mutableStateOf(reportHistory("first"))
    val full =
      when {
        replaced -> reportHistory("third", "fourth")
        growing -> reportHistory("first", "second", "third")
        else -> reportHistory("first", "second")
      }

    fun ComponentActivity.showResults(initial: PreviousChatReader?) {
      setContent {
        val timeline = if (cached || waiting) partial else full
        reader =
          rememberChatReaderScrollController(
            session,
            timeline,
            historyLoading = false,
            historyFromCache = cached,
            ownerKey = checkNotNull(previous.state.ownerSessionKey),
            previousReader = initial,
          )
        LazyColumn(state = reader.listState, reverseLayout = true, modifier = Modifier.height(300.dp)) {
          items(timeline.items, key = ::chatTimelineItemKey) { item ->
            val height =
              if (tall && item is ChatTimelineItem.ToolActivity && reader.expandedTools[item]?.openResults.isNullOrEmpty()) {
                (60 * item.tools.size).dp
              } else {
                450.dp
              }
            BasicText(chatTimelineItemKey(item), modifier = Modifier.height(height))
          }
        }
      }
      advanceFrames()
    }

    var activity = Robolectric.buildActivity(ComponentActivity::class.java).setup()
    try {
      activity.get().showResults(previous)
      val first = partial.items.first() as ChatTimelineItem.ToolActivity
      assertEquals(previous.state.readingItemKey, chatTimelineItemKey(first))
      assertEquals(emptySet<Pair<String, String?>>(), checkNotNull(reader.expandedTools[first]).openResults)
      if (recreate) {
        if (delayed) {
          cached = false
          advanceFrames()
        }
        if (growing) {
          partial = reportHistory("first", "second")
          advanceFrames()
        }
        val row = reader.listState.firstVisibleItemIndex
        val visibleOffset = reader.listState.firstVisibleItemScrollOffset
        val saved = Bundle()
        activity.pause().stop().saveInstanceState(saved)
        activity.destroy()
        activity = Robolectric.buildActivity(ComponentActivity::class.java).setup(saved)
        activity.get().showResults(null)
        assertEquals(row, reader.listState.firstVisibleItemIndex)
        assertEquals(visibleOffset, reader.listState.firstVisibleItemScrollOffset)
        assertEquals(emptySet<Pair<String, String?>>(), checkNotNull(reader.expandedTools[first]).openResults)
      }
      cached = false
      advanceFrames()
      if (delayed) {
        if (tall) {
          assertEquals(1, reader.listState.firstVisibleItemIndex)
        } else {
          assertEquals(23, reader.listState.firstVisibleItemScrollOffset)
        }
        assertEquals(emptySet<Pair<String, String?>>(), checkNotNull(reader.expandedTools[first]).openResults)
        if (manual) reader.navigation.pause()
        waiting = false
        advanceFrames()
      }
      val both = full.items.first() as ChatTimelineItem.ToolActivity
      assertEquals(previous.state.readingItemKey, chatTimelineItemKey(both))
      val expected =
        when {
          replaced || manual -> emptySet()
          growing -> setOf("first" to "first", "second" to "second", "third" to "third")
          else -> setOf("first" to "first", "second" to "second")
        }
      assertEquals(expected, checkNotNull(reader.expandedTools[both]).openResults)
      assertEquals(0, reader.listState.firstVisibleItemIndex)
      assertEquals(offset, reader.listState.firstVisibleItemScrollOffset)
    } finally {
      activity.pause().stop().destroy()
    }
  }

  @Test
  fun unmatchedPreviousResultDoesNotHideNewReplies() = checkChangedTail(cached = false)

  @Test
  fun mismatchedCacheDoesNotDiscardAnExactLiveResult() = checkChangedTail(cached = true)

  @Test
  fun partialPreviousResultsDoNotBlockJumpToANewReply() = checkChangedTail(cached = false, partial = true)

  @Test
  fun previousResultOpensWhenItsOutputArrivesAfterTheCall() = checkChangedTail(cached = false, awaitingOutput = true)

  @Test
  fun anUnfinishedCacheReplacementCannotVetoTheOriginalLiveCall() = checkChangedTail(cached = true, awaitingOutput = true)

  private fun checkChangedTail(
    cached: Boolean,
    partial: Boolean = false,
    awaitingOutput: Boolean = false,
  ) {
    val owner = ChatComposerOwner("gateway", "scout", "agent:scout:reading")
    val original = if (partial) reportHistory("first", "second") else reportHistory("first")
    val selected = if (partial) oldToolGroup(true, true, history = original) else oldToolGroup(true, history = original)
    val previous = checkNotNull(selected.forOwner(owner))
    val call = if (cached && awaitingOutput) "replacement" else "first"
    var timeline by mutableStateOf(if (awaitingOutput) reportHistory(call, awaitingOutput = true) else reportHistory(call, reply = 1))
    var fromCache by mutableStateOf(cached)
    val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup()
    try {
      activity.get().setContent {
        reader =
          rememberChatReaderScrollController(
            session,
            timeline,
            historyLoading = false,
            historyFromCache = fromCache,
            ownerKey = checkNotNull(previous.state.ownerSessionKey),
            previousReader = previous,
          )
        LazyColumn(state = reader.listState, reverseLayout = true, modifier = Modifier.height(300.dp)) {
          items(timeline.items, key = ::chatTimelineItemKey) { BasicText(chatTimelineItemKey(it), modifier = Modifier.height(450.dp)) }
        }
      }
      advanceFrames()
      val group = original.items.first() as ChatTimelineItem.ToolActivity
      assertEquals(if (awaitingOutput) 0 else 1, reader.listState.firstVisibleItemIndex)
      assertEquals(23, reader.listState.firstVisibleItemScrollOffset)
      assertTrue(checkNotNull(reader.expandedTools[group]).openResults.isEmpty())
      if (cached || awaitingOutput) {
        timeline = original
        fromCache = false
        advanceFrames()
        assertEquals(setOf("first" to "first"), checkNotNull(reader.expandedTools[group]).openResults)
        return
      }
      timeline = reportHistory("first", reply = 2)
      advanceFrames()
      assertTrue(checkNotNull(reader.expandedTools[group]).openResults.isEmpty())
      assertTrue(reader.showJumpToLatest)
      reader.jumpToLatest()
      advanceFrames()
      assertEquals(
        "message:reply-2",
        reader.listState.layoutInfo.visibleItemsInfo
          .first()
          .key,
      )
      timeline = original
      advanceFrames()
      assertTrue(checkNotNull(reader.expandedTools[group]).openResults.isEmpty())
    } finally {
      activity.pause().stop().destroy()
    }
  }

  @Test
  fun previousResultsRejectAChangedTailBeforeTheFirstObservation() {
    val original = reportHistory("first")
    val replacement = reportHistory("other")
    val saved = oldToolGroup(true).state.copy(latestUserMessageVersion = original.latestUserMessageVersion, latestContentVersion = original.latestContentVersion)
    val disclosure = ChatToolDisclosure(null, null, 20, null)
    val waiting = saved.restoreResults(replacement.items.first() as ChatTimelineItem.ToolActivity, disclosure, replacement)
    assertEquals(emptySet<Pair<String, String?>>(), disclosure.openResults)
    waiting.restoreResults(original.items.first() as ChatTimelineItem.ToolActivity, disclosure, original)
    assertEquals(setOf("first" to "first"), disclosure.openResults)
  }

  @Test
  fun rawPreviewOffsetAlreadyIncludesTheShowAllButton() {
    val tools =
      (1..21).map { index ->
        ChatMessageContent(type = "toolCall", toolActivity = ChatToolActivity("call-$index", "read", "report", "done", false))
      }
    val messages = listOf(ChatMessage(id = "source", role = "assistant", content = tools, timestampMs = 5L))
    val timeline = prepareChatHistory(messages, "reading", "main").buildTimeline(0, emptyList(), null)
    val group = timeline.items.single() as ChatTimelineItem.ToolActivity

    fun ComponentActivity.showPreview(measureButton: Boolean) {
      setContent {
        reader = rememberChatReaderScrollController(session, timeline, historyLoading = false)
        LazyColumn(state = reader.listState, reverseLayout = true, modifier = Modifier.height(300.dp)) {
          items(timeline.items, key = ::chatTimelineItemKey) {
            Column {
              BasicText("Reports", modifier = Modifier.height(480.dp))
              reader.expandedTools[group]?.let { disclosure ->
                val button = if (measureButton) with(disclosure) { Modifier.measureShowAllHeight() } else Modifier
                BasicText("Show all 21 tools", modifier = button.height(48.dp))
              }
            }
          }
        }
      }
      advanceFrames()
    }

    val state = Bundle()
    val first = Robolectric.buildActivity(ComponentActivity::class.java).setup()
    try {
      first.get().showPreview(measureButton = false)
      reader.expandedTools[group] = 20
      advanceFrames()
      reader.navigation.launch(first.get().lifecycleScope) { reader.listState.scrollToItem(0, 83) }
      advanceFrames()
      first.pause().stop().saveInstanceState(state)
    } finally {
      first.destroy()
    }
    val saved = checkNotNull(readerSnapshot(state))
    assertEquals(20, saved.size)
    assertEquals(83, saved[12])
    assertEquals(20, saved[16])
    assertEquals(group.tools[19].key, saved[17])
    assertEquals(-1, saved[18])
    val restored = Robolectric.buildActivity(ComponentActivity::class.java).setup(state)
    try {
      restored.get().showPreview(measureButton = true)
      assertEquals(20, checkNotNull(reader.expandedTools[group]).limit)
      assertEquals(83, reader.listState.firstVisibleItemScrollOffset)
    } finally {
      restored.pause().stop().destroy()
    }
  }

  @Test
  fun anOldGroupReopensOnlyTheResultsItCanIdentify() {
    val calls = listOf("first", "second").map { ChatTimelineTool(it, ChatToolActivity(it, "read", "report", "done", false)) }
    val group = ChatTimelineItem.ToolActivity("reports", calls)
    val disclosure = ChatToolDisclosure(null, null, 20, null)
    val partial = oldToolGroup(true, false).state
    assertEquals(20, partial.readingToolLimit)
    partial.restoreResults(group, disclosure)
    assertEquals(emptySet<Pair<String, String?>>(), disclosure.openResults)
    val open = oldToolGroup(true).state
    open.restoreResults(group, disclosure)
    open.restoreResults(group.copy(key = "other", disclosureKey = "other", tools = calls.take(1)), disclosure)
    assertEquals(emptySet<Pair<String, String?>>(), disclosure.openResults)
    open.restoreResults(group.copy(tools = calls.take(1)), disclosure)
    assertEquals(setOf("first" to "first"), disclosure.openResults)
  }

  @Test
  @Config(application = NodeApp::class, shadows = [MainActivityLifecycleTest.StartupApplication::class])
  fun backDuringPreviousChatLookupKeepsOverviewOpen() = restorePreviousShell(leave = true)

  @Test
  @Config(application = NodeApp::class, shadows = [MainActivityLifecycleTest.StartupApplication::class])
  fun previousChatReopensOnlyItsExpandedWorkAwayFromTheReadingRow() = restorePreviousShell(leave = false)

  @Test
  @Config(application = NodeApp::class, shadows = [MainActivityLifecycleTest.StartupApplication::class])
  fun aNewSelectionWinsDuringPreviousChatLookup() = restorePreviousShell(leave = true, select = "agent:scout:dashboard:harbor")

  private fun restorePreviousShell(
    leave: Boolean,
    select: String? = null,
  ) {
    val app = RuntimeEnvironment.getApplication() as NodeApp
    val gateway = "manual|harbor.example.test|443"
    val key = "agent:scout:dashboard:reef"
    app.prefs.gatewayRegistry.upsert(GatewayRegistryEntry(gateway, GatewayRegistryEntryKind.MANUAL, "Harbor"))
    app.prefs.gatewayRegistry.setActive(gateway)
    app.prefs.gatewayRegistry.setConnectionEnabled(gateway, false)
    app.prefs.setOnboardingCompleted(true)
    AndroidClientDatabases.inMemory(app).use { databases ->
      val cache = databases.transcriptCache()
      val lookup = CompletableDeferred<Unit>()
      val release = CompletableDeferred<Unit>()
      val delayed =
        object : ChatTranscriptCache by cache {
          override suspend fun loadSessionOwners(gatewayId: String): List<ChatSessionEntry> {
            lookup.complete(Unit)
            release.await()
            return cache.loadSessionOwners(gatewayId)
          }
        }
      val sessionEntry = ChatSessionEntry(key, 50L, ownerAgentId = "scout", displayName = "Reef survey")
      val messages =
        listOf("Check the reef", "Reading tide logs", "Calm.", "Check the harbor", "Reading harbor logs", "Clear.").mapIndexed { i, text ->
          ChatMessage(
            id = "line-$i",
            role = if (i % 3 == 0) "user" else "assistant",
            content = listOf(ChatMessageContent(type = "text", text = text)),
            timestampMs = 1_000L + i * 2_000L + if (i == 5) 1_000L else 0L,
            phase = if (i % 3 == 1) "commentary" else null,
            idempotencyKey = "key-$i",
          )
        }
      runBlocking {
        cache.saveLastDefaultAgentId(gateway, "main")
        cache.saveSessions(gateway, "scout", listOf(sessionEntry))
        cache.saveTranscript(gateway, "scout", key, messages, sessionEntry)
      }
      val runtime = NodeRuntime(app, app.prefs, delayed)
      bindNodeRuntimeTestFixture(app, runtime)
      val model = MainViewModel(app, app.prefs, SavedStateHandle())
      val models = ViewModelStore().apply { put("navigation", model) }
      val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup()
      try {
        val fields = listOf(true, "$gateway|scout|$key", true, "LatestContent", false, false, "", false, "", false, "", "", 0)
        val registry =
          SaveableStateRegistry(
            mapOf(
              "navigation" to listOf(listOf("Chat", "Home", "", "false", "main")),
              "sidebar" to listOf(mutableStateOf(listOf("key-5"))),
              "reader" to listOf(mutableStateOf(listOf("key-2")), mutableStateOf(fields)),
            ),
          ) { true }
        val saved = checkNotNull(PreviousChatReader.read(registry))
        var restoring by mutableStateOf(true)
        val job =
          model.viewModelScope.launch(start = CoroutineStart.UNDISPATCHED) {
            model.restorePreviousChatReader(saved)
            restoring = false
          }
        activity.get().setContent { OpenClawTheme { RootScreen(model, restoringChat = restoring) } }
        composeRule.waitUntil(10_000) { composeRule.runOnIdle { lookup.isCompleted || job.isCompleted } }
        assertTrue(lookup.isCompleted)
        composeRule.onNodeWithText("Loading thread").assertIsDisplayed()
        if (leave) {
          composeRule.runOnIdle { activity.get().onBackPressedDispatcher.onBackPressed() }
          composeRule.onNodeWithTag("sidebar-open-overview").assertIsDisplayed()
        }
        if (select != null) {
          composeRule.runOnIdle { model.switchChatSession(select, "scout") }
          composeRule.waitUntil(10_000) { composeRule.runOnIdle { model.chatSessionKey.value == select } }
        }
        release.complete(Unit)
        composeRule.waitUntil(10_000) { composeRule.runOnIdle { job.isCompleted } }
        assertEquals(select ?: key, model.chatSessionKey.value)
        assertEquals(select ?: key, runtime.chat.sessionKey.value)
        if (leave) {
          composeRule.onNodeWithTag("sidebar-open-overview").assertIsDisplayed()
          composeRule.onNodeWithTag("chat-composer-surface").assertDoesNotExist()
        } else {
          composeRule.waitUntil(10_000) { composeRule.runOnIdle { model.chatMessages.value.size == messages.size } }
          composeRule.onNodeWithText("Clear.").assertIsDisplayed()
          composeRule.onNodeWithText("Reading harbor logs").assertDoesNotExist()
          val worked = hasText("Worked for 4s") and hasClickAction()
          composeRule.onNode(hasScrollToIndexAction()).performScrollToNode(worked)
          composeRule.onNodeWithText("Reading tide logs").assertIsDisplayed()
          composeRule.onNode(worked).assertIsDisplayed().performClick()
          composeRule.onNodeWithText("Reading tide logs").assertDoesNotExist()
        }
      } finally {
        release.complete(Unit)
        activity.pause().stop().destroy()
        models.clear()
        closeNodeRuntimeTestFixture(runtime)
        bindNodeRuntimeTestFixture(app, null)
      }
    }
  }

  @Test
  fun previousWorkMatchesOnlyOneReplyWhenLiveEntryIdsArrive() {
    val messages =
      (1..3).flatMap { turn ->
        listOf("user", "assistant", "assistant").mapIndexed { index, role ->
          ChatMessage(
            id = "local-$turn-$index",
            entryId = "entry-$turn-$index",
            timestampMs = null,
            idempotencyKey =
              when {
                index != 2 -> null
                turn == 1 -> "first"
                else -> "reused"
              },
            role = role,
            phase = if (index == 1) "commentary" else null,
            content = listOf(ChatMessageContent(type = "text", text = "Step $turn-$index")),
          )
        }
      }
    val history = prepareChatHistory(messages, "main", "main")
    val previous = setOf("first", "reused", "older-page")

    fun opened(timeline: ChatTimeline): Set<String> =
      timeline.items
        .filterIsInstance<ChatTimelineItem.WorkedSummary>()
        .filter { it.expanded }
        .mapTo(mutableSetOf()) { it.key }

    val provisional = history.matchPreviousWork(previous, historySettled = false)
    assertEquals(previous, provisional.remaining)
    val visible = history.buildTimeline(0, emptyList(), null, expandedWorkKeys = provisional.expanded)
    assertEquals(setOf("entry-1-2"), opened(visible))
    val summaries = visible.items.filterIsInstance<ChatTimelineItem.WorkedSummary>()
    val resolved = prepareChatHistory(messages.take(6), "main", "main")
    val later = resolved.matchPreviousWork(provisional.remaining)
    assertEquals(setOf("entry-1-2", "entry-2-2"), opened(resolved.buildTimeline(0, emptyList(), null, expandedWorkKeys = later.expanded)))
    val tappedOther = provisional.keysFor(summaries.single { it.key == "entry-3-2" })
    val closed = provisional.keysFor(summaries.single { it.key == "entry-1-2" })
    val afterTaps = resolved.matchPreviousWork(provisional.remaining - tappedOther - closed)
    assertEquals(setOf("entry-2-2"), opened(resolved.buildTimeline(0, emptyList(), null, expandedWorkKeys = afterTaps.expanded)))
    val uniqueCache = resolved.matchPreviousWork(previous, historySettled = false)
    assertEquals(later.expanded, uniqueCache.expanded)
    assertEquals(previous, uniqueCache.remaining)
    val matched = history.matchPreviousWork(uniqueCache.remaining)
    val timeline = history.buildTimeline(0, emptyList(), null, expandedWorkKeys = matched.expanded)
    assertEquals(3, timeline.items.filterIsInstance<ChatTimelineItem.WorkedSummary>().size)
    assertEquals(setOf("entry-1-2"), opened(timeline))
    assertEquals(setOf("older-page"), matched.remaining)
  }

  @Test
  fun previousActivityRestoresAReaderFromADifferentRegistration() {
    val state = Bundle()
    val previous = Robolectric.buildActivity(ComponentActivity::class.java).setup()
    try {
      previous.get().setContent {
        rememberSaveable(saver = ShellNavigation.Saver) { ShellNavigation(Tab.Chat) }
        rememberSaveable(
          session,
          stateSaver =
            listSaver<String, Any>(
              save = { listOf(true, session, true, "", true, false, "", false, "", false, "", it, 23) },
              restore = { it[11] as String },
            ),
        ) { mutableStateOf("message:row-20") }
      }
      advanceFrames()
      previous.pause().stop().saveInstanceState(state)
    } finally {
      previous.destroy()
    }
    val restored = Robolectric.buildActivity(ComponentActivity::class.java).setup(state)
    try {
      val owner = ChatComposerOwner("gateway", "scout", "agent:scout:reading")
      val timeline = prepareChatHistory(rows(35), owner.sessionKey, "main").buildTimeline(0, emptyList(), null)
      restored.get().setContent {
        val registry = checkNotNull(LocalSaveableStateRegistry.current)
        val saved = remember { checkNotNull(PreviousChatReader.read(registry)) }
        assertNull(saved.forOwner(owner.copy(gatewayStableId = "other")))
        assertNull(saved.forOwner(owner.copy(sessionKey = "other")))
        assertNull(saved.forOwner(owner.copy(agentId = "other")))
        assertNull(saved.forOwner(owner.copy(routingVerified = false)))
        val previousReader = remember { checkNotNull(saved.forOwner(owner)) }
        key(owner) {
          reader =
            rememberChatReaderScrollController(
              session,
              timeline,
              historyLoading = false,
              ownerKey = chatReaderOwnerKey(listOf("gateway", owner.agentId, owner.sessionKey)),
              previousReader = previousReader,
            )
          LazyColumn(state = reader.listState, reverseLayout = true, modifier = Modifier.height(300.dp)) {
            items(timeline.items, key = ::chatTimelineItemKey) { item ->
              BasicText(chatTimelineItemKey(item), modifier = Modifier.height(60.dp))
            }
          }
        }
      }
      advanceFrames()
      val visible = reader.listState.layoutInfo.visibleItemsInfo
      assertEquals("message:row-20", visible.first().key)
      assertEquals(23, reader.listState.firstVisibleItemScrollOffset)
    } finally {
      restored.pause().stop().destroy()
    }
  }

  private fun previousMessage(vararg positions: List<Int>): PreviousChatReader {
    val owner = ChatComposerOwner("gateway", "scout", "agent:scout:reading")
    val saved = prepareChatHistory(rows(30), owner.sessionKey, "main").buildTimeline(0, emptyList(), null)
    val fields = listOf(true, session, true, "", true, false, "", false, "", true, saved.latestContentVersion, "message:row-20", 23)
    val registry =
      SaveableStateRegistry(
        mapOf(
          "navigation" to listOf(listOf("Chat", "Home", "", "false", "main")),
          "reader" to listOf(mutableStateOf(fields)),
          "list" to positions.toList(),
          "other" to listOf(listOf(2, 0)),
        ),
      ) { true }
    return checkNotNull(PreviousChatReader.read(registry)?.forOwner(owner))
  }

  @Test
  fun previousReaderDoesNotGuessAnUnrelatedListPosition() {
    val cached = rows(30).map { it.copy(id = "cache-" + it.id) }
    val timeline = prepareChatHistory(cached, "agent:scout:reading", "main").buildTimeline(0, emptyList(), null)
    assertNull(previousMessage(listOf(10, 24)).state.provisionalMessageIndex(timeline))
    assertNull(previousMessage(listOf(10, 23), listOf(12, 23)).state.provisionalMessageIndex(timeline))
    val state = previousMessage(listOf(10, 23)).state
    assertNull(state.provisionalMessageIndex(timeline.copy(latestUserMessageVersion = "different prompt")))
    assertNull(state.provisionalMessageIndex(timeline.copy(latestContentVersion = "changed:answer")))
  }

  @Test
  fun previousReaderRecognizesAnIdleHistoryButNotAnActiveSubagent() {
    val old = prepareChatHistory(rows(30), "agent:scout:reading", "main")
    val cached = prepareChatHistory(rows(30).map { it.copy(id = "cache-" + it.id) }, "agent:scout:reading", "main")
    val timeline = cached.buildTimeline(0, emptyList(), null)
    val original = old.rawHistoryVersionPrefix + ":runs=0:tools=:stream=0:outbox=:questions="
    val state = previousMessage(listOf(10, 23)).state.copy(latestContentVersion = original)
    val idle = cached.rawHistoryVersionPrefix + ":runs=0:subagents=false:tools=:stream=0:outbox=:questions="
    val waiting = cached.rawHistoryVersionPrefix + ":runs=0:subagents=true:tools=:stream=0:outbox=:questions="
    val current = checkNotNull(state.provisionalMessageIndex(timeline))
    val explicit = checkNotNull(state.provisionalMessageIndex(timeline.copy(latestContentVersion = idle)))
    assertEquals(10, current)
    assertEquals("message:cache-row-20", chatTimelineItemKey(timeline.items[current]))
    assertEquals("message:cache-row-20", chatTimelineItemKey(timeline.items[explicit]))
    assertNull(state.provisionalMessageIndex(timeline.copy(latestContentVersion = waiting)))
  }

  @Test
  fun previousReaderRebindsTheCachedPositionWhenRoomRegeneratesIds() = checkPreviousMessage()

  @Test
  fun missingCachedImageDoesNotDisplaceTheOriginalLiveKey() = checkPreviousMessage(imageGap = true, exact = true)

  @Test
  fun missingCachedImageDoesNotBecomeASavedAnchorOnRotation() = checkPreviousMessage(imageGap = true, recreate = true)

  @Test
  fun missingCachedImageCannotOverrideManualReading() = checkPreviousMessage(imageGap = true, manual = true)

  @Test
  fun provisionalIndexIsAbandonedForUnrelatedHistory() = checkPreviousMessage(disjoint = true)

  @Test
  fun provisionalPositionDoesNotStopTheSearchForTheExactOlderMessage() = checkPreviousMessage(exact = true, pageAttempts = 1)

  @Test
  fun aFailedPageKeepsTheProvisionalPositionUntilRetryFindsTheMessage() = checkPreviousMessage(exact = true, pageAttempts = 2)

  @Test
  fun scrollingAfterAPageFailureMakesTheNextLoadManual() = checkPreviousMessage(exact = true, manual = true, pageAttempts = 2)

  @Test
  fun aShortReaderKeepsBothRetryAndTheTranscriptReachable() = checkPreviousMessage(exact = true, pageAttempts = 2, compact = true)

  private fun checkPreviousMessage(
    imageGap: Boolean = false,
    exact: Boolean = false,
    recreate: Boolean = false,
    manual: Boolean = false,
    disjoint: Boolean = false,
    pageAttempts: Int = 0,
    compact: Boolean = false,
  ) {
    val previous = previousMessage(listOf(10, 23))
    var messages by mutableStateOf(emptyList<ChatMessage>())
    var cached by mutableStateOf(true)
    var loads by mutableStateOf(0)
    var manualLoads = 0

    fun ComponentActivity.showMessages(initial: PreviousChatReader?) {
      setContent {
        val shortPage = !cached && loads < pageAttempts
        val failed = shortPage && loads > 0
        val visible = if (shortPage) messages.drop(20) else messages
        val timeline = prepareChatHistory(visible, "agent:scout:reading", "main").buildTimeline(0, emptyList(), null)
        reader =
          rememberChatReaderScrollController(
            session,
            timeline,
            historyLoading = messages.isEmpty() || failed,
            historyFromCache = cached,
            olderPagesLoaded = if (loads > 0 && !shortPage) 1 else 0,
            olderRestoreFailed = failed,
            onRestoreOlderHistory = if (shortPage) ({ loads++ }) else null,
            ownerKey = checkNotNull(previous.state.ownerSessionKey),
            previousReader = initial,
          )
        ClawDesignTheme {
          ChatHistoryList(
            reader = reader,
            paging = ChatHistoryPaging(hasOlder = shortPage, failed = failed),
            enabled = true,
            showBoundary = visible.isNotEmpty(),
            onLoadPage = { older ->
              check(older)
              manualLoads++
              loads++
            },
            modifier = Modifier.height(if (compact) 48.dp else 300.dp),
          ) {
            items(timeline.items, key = ::chatTimelineItemKey) { item ->
              BasicText(chatTimelineItemKey(item), modifier = Modifier.height(60.dp))
            }
          }
        }
      }
      advanceFrames()
    }

    var activity = Robolectric.buildActivity(ComponentActivity::class.java).setup()
    try {
      activity.get().showMessages(previous)
      messages = rows(30).filterNot { imageGap && it.id == "row-25" }.map { it.copy(id = "cache-" + it.id) }
      advanceFrames()
      val list = reader.listState
      val initialRows = list.layoutInfo.visibleItemsInfo
      if (!imageGap) assertEquals("message:cache-row-20", initialRows.first().key)
      assertEquals(10, list.firstVisibleItemIndex)
      assertEquals(23, list.firstVisibleItemScrollOffset)
      if (recreate) {
        val state = Bundle()
        activity.pause().stop().saveInstanceState(state)
        activity.destroy()
        activity = Robolectric.buildActivity(ComponentActivity::class.java).setup(state)
        activity.get().showMessages(null)
        assertEquals(10, reader.listState.firstVisibleItemIndex)
        assertEquals(23, reader.listState.firstVisibleItemScrollOffset)
      }
      if (manual && pageAttempts == 0) {
        reader.navigation.launch(activity.get().lifecycleScope) { list.scrollToItem(12, 41) }
        advanceFrames()
        val selected = list.layoutInfo.visibleItemsInfo
        assertEquals("message:cache-row-17", selected.first().key)
      }
      messages =
        rows(35).map { message ->
          when {
            disjoint -> message.copy(id = "other-" + message.id, timestampMs = checkNotNull(message.timestampMs) + 100)
            imageGap && message.id == "row-25" -> message.copy(content = listOf(ChatMessageContent(type = "image", mimeType = "image/png", base64 = "AQ==")))
            exact && message.id == "row-20" -> message
            else -> message.copy(id = "live-" + message.id)
          }
        }
      if (pageAttempts > 0) {
        val extra = rows(if (pageAttempts == 1) 4 else 12).map { it.copy(id = "new-" + it.id, timestampMs = 21L) }
        messages = messages.take(20) + extra + messages.drop(20)
      }
      cached = false
      advanceFrames()
      if (pageAttempts == 2) {
        assertEquals(1, loads)
        assertEquals(15, list.firstVisibleItemIndex)
        assertEquals(23, list.firstVisibleItemScrollOffset)
        val retry = composeRule.onNode(hasClickAction() and (hasText("Load older messages") or hasContentDescription("Load older messages")))
        if (manual) {
          retry.assertIsDisplayed().assertIsEnabled()
          val transcript = composeRule.onNode(hasScrollAction())
          transcript.performTouchInput { swipeDown() }
          advanceFrames()
          assertNull(reader.retryReadingRestore)
          assertEquals(1, loads)
          transcript.performScrollToIndex(list.layoutInfo.totalItemsCount - 1)
          advanceFrames()
        }
        val priorRows = list.layoutInfo.visibleItemsInfo
        val position = priorRows.first().key
        val offset = list.firstVisibleItemScrollOffset
        if (compact) {
          val area = composeRule.onNode(hasScrollAction()).getUnclippedBoundsInRoot()
          val target = retry.getUnclippedBoundsInRoot()
          assertTrue("The transcript needs a swipe target: $area", area.bottom - area.top >= 48.dp && area.right - area.left >= 48.dp)
          assertTrue("The retry needs a touch target: $target", target.bottom - target.top >= 48.dp && target.right - target.left >= 48.dp)
          assertTrue("Retry must not cover the transcript", target.left >= area.right || target.right <= area.left)
          composeRule.onNodeWithText("Could not load messages. Try again.", useUnmergedTree = true).assertIsDisplayed()
          retry.assertIsDisplayed().assertIsEnabled().performTouchInput { click() }
        } else {
          composeRule.retryOlderMessages()
        }
        advanceFrames()
        assertEquals(if (manual) 1 else 0, manualLoads)
        assertEquals(2, loads)
        retry.assertDoesNotExist()
        if (manual) {
          val currentRows = list.layoutInfo.visibleItemsInfo
          assertEquals(position, currentRows.first().key)
          assertEquals(offset, list.firstVisibleItemScrollOffset)
          return
        }
      }
      assertEquals(pageAttempts, loads)
      val expected =
        when {
          disjoint -> "message:other-row-35"
          manual -> "message:live-row-17"
          exact -> "message:row-20"
          else -> "message:live-row-20"
        }
      val expectedOffset =
        when {
          disjoint -> 0
          manual -> 41
          else -> 23
        }
      val visible = reader.listState.layoutInfo.visibleItemsInfo
      assertEquals(expected, visible.first().key)
      assertEquals(expectedOffset, reader.listState.firstVisibleItemScrollOffset)
    } finally {
      activity.pause().stop().destroy()
    }
  }

  @Test
  fun thirteenFieldSnapshotRestoresTheSameRowAndOffsetOnEitherPage() {
    val state = Bundle()
    val first = Robolectric.buildActivity(ComponentActivity::class.java).setup()
    try {
      first.get().showHistory(30)
      reader.navigation.launch(first.get().lifecycleScope) { reader.listState.scrollToItem(10, 23) }
      advanceFrames()
      first.pause().stop().saveInstanceState(state)
    } finally {
      first.destroy()
    }
    val saved = checkNotNull(readerSnapshot(state))
    assertEquals("message:row-20", saved[11])
    assertEquals(23, saved[12])
    saved.subList(13, saved.size).clear()

    checkLegacyRestore(state.deepCopy(), olderPages = 0)
    checkLegacyRestore(state.deepCopy(), olderPages = 1)
    checkLegacyRestore(state.deepCopy(), olderPages = 2)
  }

  private fun checkLegacyRestore(
    state: Bundle,
    olderPages: Int,
  ) {
    val restored = Robolectric.buildActivity(ComponentActivity::class.java).setup(state)
    try {
      val loads = restored.get().showHistory(35, olderPages)
      assertEquals(olderPages, loads)
      val list = reader.listState
      assertEquals(15, list.firstVisibleItemIndex)
      assertEquals(23, list.firstVisibleItemScrollOffset)
      assertEquals("message:row-20", list.layoutInfo.visibleItemsInfo[0].key)
      reader.jumpToLatest()
      advanceFrames()
      assertEquals(0, list.firstVisibleItemIndex)
    } finally {
      restored.pause().stop().destroy()
    }
  }

  private fun rows(count: Int) =
    (1..count).map { index ->
      ChatMessage(
        id = "row-$index",
        role = "assistant",
        phase = "final_answer",
        content = listOf(ChatMessageContent(text = "Row $index")),
        timestampMs = index.toLong(),
      )
    }

  private fun ComponentActivity.showHistory(
    count: Int,
    olderPages: Int = 0,
  ): Int {
    val messages = rows(count)
    val full = prepareChatHistory(messages, "reading", "reading").buildTimeline(0, emptyList(), null)
    val pages = (0 until olderPages).map { page -> prepareChatHistory(messages.takeLast(5 + page * 5), "reading", "reading").buildTimeline(0, emptyList(), null) }
    var loads by mutableStateOf(0)
    setContent {
      val timeline = pages.getOrNull(loads) ?: full
      reader =
        rememberChatReaderScrollController(
          session,
          timeline,
          historyLoading = false,
          olderPagesLoaded = loads,
          onRestoreOlderHistory = if (loads < olderPages) ({ loads++ }) else null,
        )
      LazyColumn(state = reader.listState, reverseLayout = true, modifier = Modifier.height(300.dp)) {
        items(timeline.items, key = ::chatTimelineItemKey) { item ->
          BasicText(chatTimelineItemKey(item), modifier = Modifier.height(60.dp))
        }
      }
    }
    advanceFrames()
    return loads
  }

  private fun advanceFrames() = composeRule.waitForIdle()

  @Suppress("DEPRECATION")
  private fun readerSnapshot(value: Any?): ArrayList<*>? =
    when (value) {
      is Bundle -> value.keySet().firstNotNullOfOrNull { readerSnapshot(value.get(it)) }
      is State<*> -> readerSnapshot(value.value)
      is ArrayList<*> -> if (value.getOrNull(1) == session) value else value.firstNotNullOfOrNull(::readerSnapshot)
      else -> null
    }
}
