package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatController
import ai.openclaw.app.chat.ChatHistoryPaging
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.chat.chatControllerTestSetup
import ai.openclaw.app.gateway.GatewayLoadedImage
import ai.openclaw.app.ui.design.ClawDesignTheme
import android.app.Application
import android.graphics.Bitmap
import androidx.compose.foundation.focusable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.onPlaced
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipe
import androidx.compose.ui.test.swipeDown
import androidx.compose.ui.test.swipeUp
import androidx.compose.ui.test.swipeWithVelocity
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.ByteArrayOutputStream

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36], qualifiers = "w360dp-h800dp-420dpi", application = Application::class)
class ChatHistoryReaderLayoutTest {
  @get:Rule
  val composeRule = createComposeRule()

  @Test
  fun snapshotOnlyAndCachedHistoryCannotClaimBeginningOfConversation() {
    var paging by mutableStateOf(ChatHistoryPaging())
    composeRule.setContent {
      ClawDesignTheme {
        ChatHistoryOlderBoundary(paging, enabled = true, showBoundary = true, onLoad = {})
      }
    }
    composeRule.onNodeWithText("Beginning of conversation").assertDoesNotExist()
    composeRule.onNodeWithText("Load earlier messages").assertDoesNotExist()
    composeRule.runOnIdle { paging = ChatHistoryPaging(olderComplete = true) }
    composeRule.onNodeWithText("Beginning of conversation").assertIsDisplayed()
    composeRule.runOnIdle { paging = ChatHistoryPaging(hasOlder = true) }
    composeRule.onNodeWithText("Beginning of conversation").assertDoesNotExist()
    composeRule.onNodeWithText("Load earlier messages").assertIsDisplayed()
    composeRule.runOnIdle { paging = ChatHistoryPaging() }
    composeRule.onNodeWithText("Beginning of conversation").assertDoesNotExist()
  }

  @Test
  @GraphicsMode(GraphicsMode.Mode.NATIVE)
  fun connectedChatSwitchKeepsPhotoLoadingUntilHealthReady() {
    var photoHealthState by mutableStateOf(ChatController.PhotoHealthState.Pending)
    var gatewayOffline by mutableStateOf(false)
    var fetches = 0
    val out = ByteArrayOutputStream()
    val bmp = Bitmap.createBitmap(16, 16, Bitmap.Config.ARGB_8888)
    bmp.compress(Bitmap.CompressFormat.PNG, 100, out)
    bmp.recycle()
    val png = out.toByteArray()
    composeRule.setContent {
      CompositionLocalProvider(LocalChatImageDecodeDispatcher provides Dispatchers.Unconfined) {
        ClawDesignTheme {
          val effectivePhotoHealth =
            if (gatewayOffline && photoHealthState == ChatController.PhotoHealthState.Pending) {
              ChatController.PhotoHealthState.Unready
            } else {
              photoHealthState
            }
          ChatBubble(
            messageId = "m1",
            entryId = "e1",
            role = "user",
            live = false,
            content = listOf(ChatMessageContent(type = "image", alt = "Switched photo", mimeType = "image/png", artifactId = "art-1")),
            onReplyMessage = {},
            sessionActionsEnabled = false,
            onRewindMessage = {},
            onForkMessage = {},
            speechState = null,
            onToggleListen = { _, _ -> },
            inlineMediaPlaybackBlocked = false,
            inlineWidgetResolverReady = photoHealthState == ChatController.PhotoHealthState.Ready,
            photoHealthState = effectivePhotoHealth,
            resolveInlineWidgetResource = { _, _ -> null },
            loadImageArtifact = {
              fetches += 1
              GatewayLoadedImage(png, "image/png")
            },
            loadMediaArtifact = { _, _, _ -> null },
          )
        }
      }
    }
    composeRule.onNodeWithContentDescription("Loading image…").assertExists()
    composeRule.onNodeWithText("Image unavailable · Tap to retry").assertDoesNotExist()
    assertEquals(0, fetches)
    composeRule.runOnIdle { gatewayOffline = true }
    composeRule.onNodeWithText("Image unavailable · Tap to retry").assertExists()
    composeRule.runOnIdle { gatewayOffline = false }
    composeRule.onNodeWithContentDescription("Loading image…").assertExists()
    composeRule.runOnIdle { photoHealthState = ChatController.PhotoHealthState.Unready }
    composeRule.onNodeWithText("Image unavailable · Tap to retry").assertExists()
    composeRule.runOnIdle { photoHealthState = ChatController.PhotoHealthState.Ready }
    composeRule.onNodeWithContentDescription("Switched photo").assertExists()
    assertEquals(1, fetches)
  }

  @OptIn(ExperimentalCoroutinesApi::class)
  @Test
  fun photoHealthStateTransitionsDirectlyFromPendingToReadyAndClearsOnFailure() =
    runTest {
      val health = CompletableDeferred<String>()
      val gateway =
        backgroundScope.chatControllerTestSetup {
          respond("chat.history", """{"sessionId":"s1","messages":[{"role":"user","content":"hi","__openclaw":{"id":"m1"}}]}""")
          respond("health") { health.await() }
        }
      val (controller) = gateway
      val observed = mutableListOf<ChatController.PhotoHealthState>()
      val collector =
        backgroundScope.launch(Dispatchers.Unconfined) {
          controller.photoHealthState.collect { observed += it }
        }
      controller.load("agent:main:alpha")
      runCurrent()
      assertFalse(controller.historyLoading.value)
      assertFalse(controller.healthOk.value)
      assertEquals(ChatController.PhotoHealthState.Pending, controller.photoHealthState.value)
      health.complete("{}")
      runCurrent()
      assertTrue(controller.healthOk.value)
      assertEquals(ChatController.PhotoHealthState.Ready, controller.photoHealthState.value)
      assertEquals(
        listOf(
          ChatController.PhotoHealthState.Unready,
          ChatController.PhotoHealthState.Pending,
          ChatController.PhotoHealthState.Ready,
        ),
        observed,
      )
      collector.cancel()

      val failingHealth = CompletableDeferred<String>()
      val failingGateway =
        backgroundScope.chatControllerTestSetup {
          respond("chat.history", """{"sessionId":"s2","messages":[{"role":"user","content":"hi","__openclaw":{"id":"m2"}}]}""")
          respond("health") { failingHealth.await() }
        }
      val (failingController) = failingGateway
      failingController.load("agent:main:beta")
      runCurrent()
      assertFalse(failingController.historyLoading.value)
      assertEquals(ChatController.PhotoHealthState.Pending, failingController.photoHealthState.value)
      failingHealth.completeExceptionally(IllegalStateException("health failed"))
      runCurrent()
      assertFalse(failingController.healthOk.value)
      assertEquals(ChatController.PhotoHealthState.Unready, failingController.photoHealthState.value)
    }

  @OptIn(ExperimentalCoroutinesApi::class)
  @Test
  fun standalonePeriodicHealthPollDoesNotEnterPendingBeforeReady() =
    runTest {
      val tickHealth = CompletableDeferred<String>()
      val gateway =
        backgroundScope.chatControllerTestSetup {
          respond("health") { tickHealth.await() }
        }
      val (controller) = gateway
      val observed = mutableListOf<ChatController.PhotoHealthState>()
      val collector =
        backgroundScope.launch(Dispatchers.Unconfined) {
          controller.photoHealthState.collect { observed += it }
        }
      controller.handleGatewayEvent("tick", null)
      runCurrent()
      assertFalse(controller.healthOk.value)
      assertEquals(ChatController.PhotoHealthState.Unready, controller.photoHealthState.value)
      tickHealth.complete("{}")
      runCurrent()
      assertTrue(controller.healthOk.value)
      assertEquals(ChatController.PhotoHealthState.Ready, controller.photoHealthState.value)
      assertEquals(
        listOf(
          ChatController.PhotoHealthState.Unready,
          ChatController.PhotoHealthState.Ready,
        ),
        observed,
      )
      collector.cancel()
    }

  @Test
  fun coldHistoryOpensAtLatestMessageOnFirstLayout() {
    assertFirstHistoryLayout(hasNewer = false)
  }

  @Test
  fun coldHistoryOpensAtLatestMessagePastNewerPageControlOnFirstLayout() {
    assertFirstHistoryLayout(hasNewer = true)
  }

  private fun assertFirstHistoryLayout(hasNewer: Boolean) {
    var messages by mutableStateOf(emptyList<ChatMessage>())
    var firstVisibleKey: Any? = null
    composeRule.setContent {
      ClawDesignTheme {
        val timeline = prepareChatHistory(messages, "session", "session").buildTimeline(0, emptyList(), null)
        val paging = ChatHistoryPaging(hasNewer = hasNewer && messages.isNotEmpty(), hasOlder = messages.isNotEmpty())
        val reader = rememberChatReaderScrollController("gateway|agent|session", timeline, historyLoading = messages.isEmpty(), historyPaging = paging)
        val recordFirstLayout =
          Modifier.onPlaced {
            if (firstVisibleKey == null) {
              val visibleItems = reader.listState.layoutInfo.visibleItemsInfo
              firstVisibleKey = visibleItems.first().key
            }
          }
        ReaderList(reader, Modifier.fillMaxWidth().height(300.dp)) {
          if (paging.hasNewer) {
            item(key = "history-newer") { Text("Load newer messages", Modifier.height(60.dp)) }
          }
          messageRows(timeline, recordFirstLayout)
          item(key = "history-older") { ChatHistoryOlderBoundary(paging, enabled = true, showBoundary = timeline.items.isNotEmpty(), onLoad = {}) }
        }
      }
    }
    composeRule.runOnIdle { messages = (1..35).map { row(it) } }
    composeRule.onNodeWithText("Message 35").assertIsDisplayed()
    assertEquals("message:row-35", firstVisibleKey)
  }

  @Test
  fun returningFromASourceLoadsThePageContainingTheForwardedMessage() {
    var messages by mutableStateOf((11..30).map { row(it) })
    var point by mutableStateOf<ChatReturnPoint?>(ChatReturnPoint("session", "main", "entry-6", 0))
    composeRule.setContent {
      ClawDesignTheme {
        val timeline = prepareChatHistory(messages, "session", "session").buildTimeline(0, emptyList(), null)
        val reader =
          rememberChatReaderScrollController(
            "gateway|main|session",
            timeline,
            historyLoading = false,
            historyPaging = ChatHistoryPaging(hasOlder = messages.size < 30),
            arriving = point,
            onArrived = { point = null },
            onLoadOlderHistory = { messages = (1..30).map { row(it) } },
          )
        ReaderList(reader, Modifier.height(300.dp)) { messageRows(timeline) }
      }
    }
    composeRule.onNodeWithText("Message 6").assertIsDisplayed()
  }

  @Test
  fun pausedViewportSurvivesOlderPageRemotePromptAndRecreation() {
    var messages by mutableStateOf((1..30).map { row(it) })
    lateinit var reader: ChatReaderScrollController
    lateinit var readerScope: CoroutineScope
    val restoration = StateRestorationTester(composeRule)
    restoration.setContent {
      ClawDesignTheme {
        val timeline = prepareChatHistory(messages, "session", "session").buildTimeline(0, emptyList(), null)
        reader = rememberChatReaderScrollController("gateway|agent|session", timeline, false)
        readerScope = rememberCoroutineScope()
        ReaderList(reader, Modifier.height(300.dp)) { messageRows(timeline) }
      }
    }
    composeRule.waitForIdle()
    // In-app navigation owns explicit reading intent; a raw LazyList jump bypasses it.
    composeRule.runOnIdle {
      reader.navigation.launch(readerScope) { reader.listState.scrollToItem(10) }
    }
    composeRule.waitForIdle()
    val before = composeRule.onNodeWithText("Message 20").assertIsDisplayed().getUnclippedBoundsInRoot()
    composeRule.runOnIdle { messages = (0 downTo -10).reversed().map { row(it) } + messages + row(31, "user") }
    composeRule.waitForIdle()
    val updated = composeRule.onNodeWithText("Message 20").assertIsDisplayed().getUnclippedBoundsInRoot()
    assertEquals(before.top.value, updated.top.value, 1f)
    assertTrue(reader.showJumpToLatest)
    restoration.emulateSavedInstanceStateRestore()
    composeRule.waitForIdle()
    val restored = composeRule.onNodeWithText("Message 20").assertIsDisplayed().getUnclippedBoundsInRoot()
    assertEquals(updated.top.value, restored.top.value, 1f)
  }

  @Test
  fun upwardScrollNearTopAutoLoadsOlderHistoryWithoutShiftingReadingPosition() {
    var messages by mutableStateOf((1..35).map { row(it) })
    var paging by mutableStateOf(ChatHistoryPaging(hasOlder = true))
    var loadCalls = 0
    lateinit var reader: ChatReaderScrollController
    lateinit var readerScope: CoroutineScope
    composeRule.setContent {
      ClawDesignTheme {
        val timeline = prepareChatHistory(messages, "session", "session").buildTimeline(0, emptyList(), null)
        val triggerLoad = {
          if (!paging.loading) {
            loadCalls += 1
            paging = paging.copy(loading = true, failed = false)
          }
        }
        reader =
          rememberChatReaderScrollController(
            "gateway|agent|autoload",
            timeline,
            false,
            historyPaging = paging,
            onLoadOlderHistory = triggerLoad,
          )
        readerScope = rememberCoroutineScope()
        ReaderList(reader, Modifier.fillMaxWidth().height(300.dp).testTag("transcript")) {
          messageRows(timeline)
          item(key = "history-older") { ChatHistoryOlderBoundary(paging, enabled = true, showBoundary = timeline.items.isNotEmpty(), onLoad = triggerLoad) }
        }
      }
    }
    val transcript = composeRule.onNodeWithTag("transcript")
    composeRule.waitForIdle()
    transcript.performTouchInput { swipeDown(startY = 80f, endY = 220f) }
    composeRule.waitForIdle()
    assertEquals(0, loadCalls)
    composeRule.runOnIdle { reader.navigation.launch(readerScope) { reader.listState.animateScrollToItem(28) } }
    composeRule.waitForIdle()
    assertEquals(0, loadCalls)
    transcript.performTouchInput {
      down(center)
      advanceEventTime(100)
      up()
    }
    composeRule.waitForIdle()
    transcript.performTouchInput { swipeUp(startY = 220f, endY = 140f) }
    composeRule.waitForIdle()
    assertEquals(0, loadCalls)

    transcript.performTouchInput { swipeDown(startY = 60f, endY = 240f) }
    composeRule.waitForIdle()
    assertEquals(1, loadCalls)
    val anchorKey =
      reader.listState.layoutInfo.visibleItemsInfo
        .first { (it.key as? String)?.startsWith("message:") == true }
        .key
    val anchor =
      composeRule.onNodeWithText(
        requireNotNull(
          messages
            .first { "message:${it.id}" == anchorKey }
            .content
            .single()
            .text,
        ),
      )
    val before = anchor.assertIsDisplayed().getUnclippedBoundsInRoot()
    composeRule.runOnIdle {
      messages = (-9..0).map { row(it) } + messages
      paging = ChatHistoryPaging(hasOlder = true, loading = false)
    }
    composeRule.waitForIdle()
    assertEquals(
      before.top.value,
      anchor
        .assertIsDisplayed()
        .getUnclippedBoundsInRoot()
        .top.value,
      1f,
    )

    composeRule.runOnIdle {
      paging = ChatHistoryPaging(hasOlder = true, failed = true)
      reader.navigation.launch(readerScope) { reader.listState.scrollToItem(messages.size - 6) }
    }
    composeRule.waitForIdle()
    val failedPageIndex = reader.listState.firstVisibleItemIndex
    transcript.performTouchInput { swipeDown(startY = 60f, endY = 240f) }
    composeRule.waitForIdle()
    assertTrue(reader.listState.firstVisibleItemIndex > failedPageIndex || reader.listState.firstVisibleItemScrollOffset > 0)
    assertEquals(1, loadCalls)
    composeRule.runOnIdle { reader.navigation.launch(readerScope) { reader.listState.scrollToItem(messages.size) } }
    composeRule.waitForIdle()
    composeRule.onNodeWithText("Couldn’t load messages").assertIsDisplayed()
    composeRule.onNodeWithText("Try again").assertIsDisplayed().performClick()
    composeRule.onNodeWithText("Earlier messages").assertIsDisplayed()
    composeRule.onNodeWithText("Couldn’t load messages").assertDoesNotExist()
    assertEquals(2, loadCalls)
  }

  @Test
  fun transcriptFlingCanReachTheOlderPageAfterRelease() {
    var requested = false
    composeRule.setContent {
      ClawDesignTheme {
        val timeline = prepareChatHistory((1..13).map { row(it) }, "session", "session").buildTimeline(0, emptyList(), null)
        val reader = rememberChatReaderScrollController("gateway|agent|fling", timeline, false, historyPaging = ChatHistoryPaging(hasOlder = true), onLoadOlderHistory = { requested = true })
        ReaderList(reader, Modifier.fillMaxWidth().height(300.dp).testTag("transcript")) { messageRows(timeline) }
      }
    }
    flingTowardHistory()
    composeRule.waitForIdle()
    assertTrue(requested)
  }

  @Test
  fun aScrollThatInterruptsTheTranscriptFlingDoesNotLoadHistory() {
    var loadCalls = 0
    lateinit var reader: ChatReaderScrollController
    lateinit var scope: CoroutineScope
    composeRule.setContent {
      ClawDesignTheme {
        val timeline = prepareChatHistory((1..35).map { row(it) }, "session", "session").buildTimeline(0, emptyList(), null)
        reader = rememberChatReaderScrollController("gateway|agent|interrupt", timeline, false, historyPaging = ChatHistoryPaging(hasOlder = true), onLoadOlderHistory = { loadCalls += 1 })
        scope = rememberCoroutineScope()
        ReaderList(reader, Modifier.fillMaxWidth().height(300.dp).testTag("transcript")) { messageRows(timeline) }
      }
    }
    composeRule.waitForIdle()
    val clock = composeRule.mainClock
    clock.autoAdvance = false
    try {
      flingTowardHistory()
      clock.advanceTimeUntil(timeoutMillis = 1_000) {
        reader.listState.isScrollInProgress && reader.listState.firstVisibleItemIndex > 0
      }
      assertTrue(
        reader.listState.layoutInfo.visibleItemsInfo
          .last()
          .index < 28,
      )
      composeRule.runOnUiThread { scope.launch { reader.listState.animateScrollToItem(28) } }
    } finally {
      clock.autoAdvance = true
    }
    composeRule.waitForIdle()
    assertEquals(28, reader.listState.firstVisibleItemIndex)
    assertEquals(0, loadCalls)
  }

  private fun flingTowardHistory() {
    val distance = with(composeRule.density) { 48.dp.toPx() }
    val velocity = with(composeRule.density) { 800.dp.toPx() }
    composeRule.onNodeWithTag("transcript").performTouchInput {
      swipeWithVelocity(center, center + Offset(0f, distance), endVelocity = velocity)
    }
  }

  @Test
  fun nestedScrollAndLayoutChangesDoNotAutoLoadOlderHistory() {
    var viewportHeight by mutableStateOf(300.dp)
    var loadCalls = 0
    val nestedListState = LazyListState(firstVisibleItemIndex = 10)
    lateinit var transcript: LazyListState
    composeRule.setContent {
      ClawDesignTheme {
        val timeline = prepareChatHistory((1..8).map { row(it) }, "session", "session").buildTimeline(0, emptyList(), null)
        val reader = rememberChatReaderScrollController("gateway|agent|nested", timeline, false, historyPaging = ChatHistoryPaging(hasOlder = true), onLoadOlderHistory = { loadCalls += 1 })
        transcript = reader.listState
        ReaderList(reader, Modifier.fillMaxWidth().height(viewportHeight).testTag("transcript")) {
          items(timeline.items, key = ::chatTimelineItemKey) { item ->
            check(item is ChatTimelineItem.Message)
            if (item.message.id == "row-8") {
              Column(Modifier.fillMaxWidth()) {
                Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).testTag("table")) {
                  Text("Wide table cell", modifier = Modifier.width(800.dp).height(40.dp))
                }
                LazyColumn(state = nestedListState, modifier = Modifier.fillMaxWidth().height(120.dp).testTag("command-output")) {
                  items(20) { line -> Text("Output line $line", modifier = Modifier.height(30.dp)) }
                }
              }
            } else {
              Text(
                item.message.content
                  .single()
                  .text
                  .orEmpty(),
                modifier = Modifier.height(60.dp).focusable(),
              )
            }
          }
        }
      }
    }
    composeRule.waitForIdle()
    val focused = composeRule.onNodeWithText("Message 6").assertIsDisplayed()
    focused.performSemanticsAction(SemanticsActions.RequestFocus) { assertTrue(it()) }
    focused.assertIsFocused()
    composeRule.runOnIdle { viewportHeight = 240.dp }
    composeRule.waitForIdle()
    assertTrue("Resize should scroll the focused row back into view", transcript.firstVisibleItemScrollOffset > 0)
    assertEquals(0, loadCalls)
    val output = composeRule.onNodeWithTag("command-output")
    output.performTouchInput { swipeDown(startY = 20f, endY = 100f) }
    composeRule.waitForIdle()
    composeRule.onNodeWithTag("table").performTouchInput { swipe(Offset(right - 10f, centerY), Offset(left + 10f, centerY + 12f)) }
    composeRule.waitForIdle()
    assertEquals(0, loadCalls)

    composeRule.runOnIdle { nestedListState.requestScrollToItem(0) }
    composeRule.waitForIdle()
    val before = output.getUnclippedBoundsInRoot().top
    output.performTouchInput {
      swipeWithVelocity(Offset(centerX, 20f), Offset(centerX, 110f), endVelocity = 600f)
    }
    composeRule.waitForIdle()
    assertTrue("The parent must receive motion at the child edge", output.getUnclippedBoundsInRoot().top > before)
    assertEquals(0, loadCalls)
    composeRule.onNodeWithTag("transcript").performTouchInput { swipeDown(startY = 40f, endY = 220f) }
    composeRule.waitForIdle()
    assertTrue("Expected direct upward scroll on transcript to trigger older load", loadCalls >= 1)
  }

  @Composable
  private fun ReaderList(
    reader: ChatReaderScrollController,
    modifier: Modifier,
    content: LazyListScope.() -> Unit,
  ) {
    CompositionLocalProvider(LocalChatReaderNavigation provides reader.navigation) {
      LazyColumn(
        state = reader.listState,
        reverseLayout = true,
        modifier = modifier.nestedScroll(reader.nestedScrollConnection).onGloballyPositioned(reader.navigation.anchors::viewportPlaced),
        content = content,
      )
    }
  }

  private fun LazyListScope.messageRows(
    timeline: ChatTimeline,
    modifier: Modifier = Modifier,
  ) {
    items(timeline.items, key = ::chatTimelineItemKey) { item ->
      ChatReaderItem(chatTimelineItemKey(item)) {
        val anchor = rememberChatReaderAnchor()
        check(item is ChatTimelineItem.Message) { "Expected a final-answer row, got $item" }
        val message = item.message
        Text(
          message.content
            .single()
            .text
            .orEmpty(),
          modifier = modifier.then(anchor?.modifier ?: Modifier).height(60.dp),
          onTextLayout = anchor?.onTextLayout,
        )
      }
    }
  }

  private fun row(
    index: Int,
    role: String = "assistant",
  ) = ChatMessage(
    id = "row-$index",
    entryId = "entry-$index",
    role = role,
    // This fixture needs individual reader rows, not commentary collapsed into work.
    phase = if (role == "assistant") "final_answer" else null,
    content = listOf(ChatMessageContent(text = "Message $index")),
    timestampMs = index.toLong(),
  )
}
