package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatHistoryPaging
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.ui.design.ClawDesignTheme
import android.app.Application
import androidx.compose.foundation.focusable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotDisplayed
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.v2.createComposeRule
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
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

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
    composeRule.onNodeWithText("Load older messages").assertDoesNotExist()
    composeRule.runOnIdle { paging = ChatHistoryPaging(olderComplete = true) }
    composeRule.onNodeWithText("Beginning of conversation").assertIsDisplayed()
    composeRule.runOnIdle { paging = ChatHistoryPaging(hasOlder = true) }
    composeRule.onNodeWithText("Beginning of conversation").assertDoesNotExist()
    composeRule.onNodeWithText("Load older messages").assertIsDisplayed()
    composeRule.runOnIdle { paging = ChatHistoryPaging() }
    composeRule.onNodeWithText("Beginning of conversation").assertDoesNotExist()
  }

  @Test
  fun pausedViewportSurvivesOlderPageRemotePromptAndRecreation() = assertPausedRecreation(replaceKeys = false)

  @Test
  fun pausedRecreationUsesRawPositionWhenTheSavedKeyDisappears() = assertPausedRecreation(replaceKeys = true)

  private fun assertPausedRecreation(replaceKeys: Boolean) {
    var messages by mutableStateOf((1..30).map { row(it) })
    var viewportHeight by mutableStateOf(300.dp)
    lateinit var reader: ChatReaderScrollController
    lateinit var readerScope: CoroutineScope
    var replaceOnDispose = false
    val restoration = StateRestorationTester(composeRule)
    restoration.setContent {
      ClawDesignTheme {
        val timeline = prepareChatHistory(messages, "session", "session").buildTimeline(0, emptyList(), null)
        reader = rememberChatReaderScrollController("gateway|agent|session", timeline, false, historyPaging = ChatHistoryPaging(hasNewer = true))
        DisposableEffect(Unit) {
          onDispose {
            if (replaceOnDispose) {
              messages = messages.map { it.copy(id = "replacement:" + it.id, entryId = "replacement:" + it.entryId) }
              replaceOnDispose = false
            }
          }
        }
        readerScope = rememberCoroutineScope()
        ReaderList(reader, Modifier.height(viewportHeight), hasNewer = true) { messageRows(timeline) }
      }
    }
    composeRule.waitForIdle()
    // In-app navigation owns explicit reading intent; a raw LazyList jump bypasses it.
    composeRule.runOnIdle {
      reader.navigation.launch(readerScope) { reader.listState.scrollToItem(20) }
    }
    composeRule.waitForIdle()
    val before = composeRule.onNodeWithText("Message 20").assertIsDisplayed().getUnclippedBoundsInRoot()
    composeRule.runOnIdle { messages = (0 downTo -10).reversed().map { row(it) } + messages + row(31, "user") }
    composeRule.waitForIdle()
    val updated = composeRule.onNodeWithText("Message 20").assertIsDisplayed().getUnclippedBoundsInRoot()
    assertEquals(before.top.value, updated.top.value, 1f)
    assertTrue(reader.showJumpToLatest)
    replaceOnDispose = replaceKeys
    restoration.emulateSavedInstanceStateRestore()
    composeRule.waitForIdle()
    val restored = composeRule.onNodeWithText("Message 20").assertIsDisplayed().getUnclippedBoundsInRoot()
    assertEquals(updated.top.value, restored.top.value, 1f)
    if (!replaceKeys) {
      composeRule.runOnIdle { reader.navigation.launch(readerScope) { reader.listState.scrollToItem(messages.size + 2) } }
      composeRule.waitForIdle()
      val boundary = composeRule.onNodeWithText("Load newer messages").assertIsDisplayed().getUnclippedBoundsInRoot()
      restoration.emulateSavedInstanceStateRestore()
      composeRule.waitForIdle()
      val restoredBoundary = composeRule.onNodeWithText("Load newer messages").assertIsDisplayed().getUnclippedBoundsInRoot()
      assertEquals("Recreating at the boundary must not revive the previous message bookmark", boundary.top.value, restoredBoundary.top.value, 1f)
    }
    composeRule.runOnIdle {
      reader.jumpToLatest()
      viewportHeight = 340.dp
    }
    composeRule.waitForIdle()
    composeRule.onNodeWithText("Message 31").assertIsDisplayed()
    composeRule.onNodeWithText("Load newer messages").assertIsNotDisplayed()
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
        ReaderList(reader, Modifier.fillMaxWidth().height(300.dp), olderBoundary = {
          ChatHistoryOlderBoundary(paging, enabled = true, showBoundary = timeline.items.isNotEmpty(), onLoad = triggerLoad)
        }) {
          messageRows(timeline)
        }
      }
    }
    val transcript = composeRule.onNodeWithTag("transcript")
    composeRule.waitForIdle()
    transcript.performTouchInput { swipeDown(startY = 80f, endY = 220f) }
    composeRule.waitForIdle()
    assertEquals(0, loadCalls)
    composeRule.runOnIdle { reader.navigation.launch(readerScope) { reader.listState.animateScrollToItem(7) } }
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
      reader.navigation.launch(readerScope) { reader.listState.scrollToItem(6) }
    }
    composeRule.waitForIdle()
    val failedPageIndex = reader.listState.firstVisibleItemIndex
    val failedPageOffset = reader.listState.firstVisibleItemScrollOffset
    transcript.performTouchInput { swipeDown(startY = 60f, endY = 240f) }
    composeRule.waitForIdle()
    assertTrue(reader.listState.firstVisibleItemIndex < failedPageIndex || (reader.listState.firstVisibleItemIndex == failedPageIndex && reader.listState.firstVisibleItemScrollOffset < failedPageOffset))
    assertEquals(1, loadCalls)
    composeRule.runOnIdle { reader.navigation.launch(readerScope) { reader.listState.scrollToItem(0) } }
    composeRule.waitForIdle()
    composeRule.onNodeWithText("Could not load messages. Try again.").assertIsDisplayed()
    composeRule.onNodeWithText("Load older messages").assertIsDisplayed().performClick()
    composeRule.onNodeWithText("Loading messages…").assertIsDisplayed()
    composeRule.onNodeWithText("Could not load messages. Try again.").assertDoesNotExist()
    assertEquals(2, loadCalls)
  }

  @Test
  fun transcriptFlingCanReachTheOlderPageAfterRelease() {
    var requested = false
    lateinit var reader: ChatReaderScrollController
    composeRule.setContent {
      ClawDesignTheme {
        val timeline = prepareChatHistory((1..13).map { row(it) }, "session", "session").buildTimeline(0, emptyList(), null)
        reader = rememberChatReaderScrollController("gateway|agent|fling", timeline, false, historyPaging = ChatHistoryPaging(hasOlder = true), onLoadOlderHistory = { requested = true })
        ReaderList(reader, Modifier.fillMaxWidth().height(300.dp)) { messageRows(timeline) }
      }
    }
    composeRule.waitForIdle()
    val start = reader.listState.firstVisibleItemIndex to reader.listState.firstVisibleItemScrollOffset
    flingTowardHistory()
    composeRule.waitForIdle()
    assertTrue("The released fling must request older history: start=$start end=${reader.listState.firstVisibleItemIndex to reader.listState.firstVisibleItemScrollOffset} rows=${reader.listState.layoutInfo.visibleItemsInfo.map { it.index }}", requested)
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
        ReaderList(reader, Modifier.fillMaxWidth().height(300.dp)) { messageRows(timeline) }
      }
    }
    composeRule.waitForIdle()
    val clock = composeRule.mainClock
    clock.autoAdvance = false
    try {
      flingTowardHistory()
      clock.advanceTimeUntil(timeoutMillis = 1_000) {
        reader.listState.isScrollInProgress && reader.listState.canScrollForward
      }
      assertTrue(
        reader.listState.layoutInfo.visibleItemsInfo
          .first()
          .index > 7,
      )
      composeRule.runOnUiThread { scope.launch { reader.listState.animateScrollToItem(7) } }
    } finally {
      clock.autoAdvance = true
    }
    composeRule.waitForIdle()
    assertEquals(7, reader.listState.firstVisibleItemIndex)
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
        ReaderList(reader, Modifier.fillMaxWidth().height(viewportHeight)) {
          items(count = timeline.items.size, key = { index -> chatTimelineItemKey(timeline.items[timeline.items.lastIndex - index]) }) { index ->
            val item = timeline.items[timeline.items.lastIndex - index]
            Spacer(Modifier.height(12.dp))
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
    hasNewer: Boolean = false,
    olderBoundary: @Composable () -> Unit = {},
    content: LazyListScope.() -> Unit,
  ) {
    CompositionLocalProvider(LocalChatReaderNavigation provides reader.navigation) {
      ChatBrowserLayout(browser = {}, modifier = modifier, transcriptModifier = reader.viewportModifier) {
        LazyColumn(
          state = reader.listState,
          contentPadding = ChatReaderContentPadding,
          modifier = Modifier.fillMaxSize().testTag("transcript"),
        ) {
          item(key = "history-older") { olderBoundary() }
          content()
          item(key = "reader-tail") { Spacer(Modifier.height(0.dp)) }
          if (hasNewer) {
            item(key = "history-newer") {
              Spacer(Modifier.height(12.dp))
              Text("Load newer messages", Modifier.height(60.dp))
            }
          }
        }
      }
    }
  }

  private fun LazyListScope.messageRows(timeline: ChatTimeline) {
    items(count = timeline.items.size, key = { index -> chatTimelineItemKey(timeline.items[timeline.items.lastIndex - index]) }) { index ->
      val item = timeline.items[timeline.items.lastIndex - index]
      ChatReaderItem(chatTimelineItemKey(item)) {
        val anchor = rememberChatReaderAnchor()
        check(item is ChatTimelineItem.Message) { "Expected a final-answer row, got $item" }
        val message = item.message
        Text(
          message.content
            .single()
            .text
            .orEmpty(),
          modifier = (anchor?.modifier ?: Modifier).height(60.dp),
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
