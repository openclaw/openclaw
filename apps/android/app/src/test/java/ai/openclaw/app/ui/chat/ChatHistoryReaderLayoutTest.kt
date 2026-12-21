package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatHistoryPaging
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.ui.design.ClawDesignTheme
import android.app.Application
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.Text
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipe
import androidx.compose.ui.test.swipeDown
import androidx.compose.ui.test.swipeUp
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CoroutineScope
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
        CompositionLocalProvider(LocalChatReaderNavigation provides reader.navigation) {
          LazyColumn(
            state = reader.listState,
            reverseLayout = true,
            modifier = Modifier.height(300.dp).nestedScroll(reader.nestedScrollConnection).onGloballyPositioned(reader.navigation.anchors::viewportPlaced),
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
                  modifier = (anchor?.modifier ?: Modifier).height(60.dp),
                  onTextLayout = anchor?.onTextLayout,
                )
              }
            }
          }
        }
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
            canAutoLoadOlderHistory = paging.hasOlder && !paging.loading && !paging.failed,
            onLoadOlderHistory = triggerLoad,
          )
        readerScope = rememberCoroutineScope()
        CompositionLocalProvider(LocalChatReaderNavigation provides reader.navigation) {
          LazyColumn(
            state = reader.listState,
            reverseLayout = true,
            modifier =
              Modifier
                .fillMaxWidth()
                .height(300.dp)
                .testTag("transcript")
                .nestedScroll(reader.nestedScrollConnection)
                .onGloballyPositioned(reader.navigation.anchors::viewportPlaced),
          ) {
            items(timeline.items, key = ::chatTimelineItemKey) { item ->
              ChatReaderItem(chatTimelineItemKey(item)) {
                val anchor = rememberChatReaderAnchor()
                check(item is ChatTimelineItem.Message)
                Text(
                  item.message.content
                    .single()
                    .text
                    .orEmpty(),
                  modifier = (anchor?.modifier ?: Modifier).height(60.dp),
                  onTextLayout = anchor?.onTextLayout,
                )
              }
            }
            item(key = "history-older") { ChatHistoryOlderBoundary(paging, enabled = true, showBoundary = timeline.items.isNotEmpty(), onLoad = triggerLoad) }
          }
        }
      }
    }
    composeRule.waitForIdle()
    // Far from the older edge and programmatic animated scroll into the prefetch zone must not trigger.
    composeRule.onNodeWithTag("transcript").performTouchInput { swipeDown(startY = 80f, endY = 220f) }
    composeRule.waitForIdle()
    assertEquals(0, loadCalls)
    composeRule.runOnIdle { reader.navigation.launch(readerScope) { reader.listState.animateScrollToItem(28) } }
    composeRule.waitForIdle()
    assertEquals(0, loadCalls)
    // A touch-down or downward scroll after animated forward navigation must not fire a stale forward load.
    composeRule.onNodeWithTag("transcript").performTouchInput {
      down(center)
      advanceEventTime(100)
      up()
    }
    composeRule.waitForIdle()
    composeRule.onNodeWithTag("transcript").performTouchInput { swipeUp(startY = 220f, endY = 140f) }
    composeRule.waitForIdle()
    assertEquals(0, loadCalls)

    // Reader's own upward scroll near the top auto-loads and preserves reading position.
    composeRule.onNodeWithTag("transcript").performTouchInput { swipeDown(startY = 60f, endY = 240f) }
    composeRule.waitForIdle()
    assertEquals(1, loadCalls)
    val anchorKey =
      reader.listState.layoutInfo.visibleItemsInfo
        .first { (it.key as? String)?.startsWith("message:") == true }
        .key
    val anchorText = "Message ${messages.first { "message:${it.id}" == anchorKey }.id.removePrefix("row-")}"
    val before = composeRule.onNodeWithText(anchorText).assertIsDisplayed().getUnclippedBoundsInRoot()
    composeRule.runOnIdle {
      messages = (-9..0).map { row(it) } + messages
      paging = ChatHistoryPaging(hasOlder = true, loading = false)
    }
    composeRule.waitForIdle()
    assertEquals(
      before.top.value,
      composeRule
        .onNodeWithText(anchorText)
        .assertIsDisplayed()
        .getUnclippedBoundsInRoot()
        .top.value,
      1f,
    )

    // Failed loads pause auto-loading until the user taps Load older messages.
    composeRule.runOnIdle {
      paging = ChatHistoryPaging(hasOlder = true, failed = true)
      reader.navigation.launch(readerScope) { reader.listState.scrollToItem(messages.size) }
    }
    composeRule.waitForIdle()
    composeRule.onNodeWithTag("transcript").performTouchInput { swipeDown(startY = 60f, endY = 240f) }
    composeRule.waitForIdle()
    assertEquals(1, loadCalls)
    composeRule.onNodeWithText("Load older messages").assertIsDisplayed().performClick()
    assertEquals(2, loadCalls)
  }

  @Test
  fun nestedScrollAndLayoutChangesDoNotAutoLoadOlderHistory() {
    var viewportHeight by mutableStateOf(300.dp)
    var loadCalls = 0
    val nestedListState = LazyListState(firstVisibleItemIndex = 10)
    composeRule.setContent {
      ClawDesignTheme {
        val timeline = prepareChatHistory((1..8).map { row(it) }, "session", "session").buildTimeline(0, emptyList(), null)
        val reader = rememberChatReaderScrollController("gateway|agent|nested", timeline, false, canAutoLoadOlderHistory = true, onLoadOlderHistory = { loadCalls += 1 })
        CompositionLocalProvider(LocalChatReaderNavigation provides reader.navigation) {
          LazyColumn(
            state = reader.listState,
            reverseLayout = true,
            modifier =
              Modifier
                .fillMaxWidth()
                .height(viewportHeight)
                .testTag("transcript")
                .nestedScroll(reader.nestedScrollConnection)
                .onGloballyPositioned(reader.navigation.anchors::viewportPlaced),
          ) {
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
                  modifier = Modifier.height(60.dp),
                )
              }
            }
          }
        }
      }
    }
    composeRule.waitForIdle()
    composeRule.runOnIdle { viewportHeight = 240.dp }
    composeRule.waitForIdle()
    composeRule.onNodeWithTag("command-output").performTouchInput { swipeDown(startY = 20f, endY = 100f) }
    composeRule.waitForIdle()
    composeRule.onNodeWithTag("table").performTouchInput { swipe(Offset(right - 10f, centerY), Offset(left + 10f, centerY + 12f)) }
    composeRule.waitForIdle()
    assertEquals(0, loadCalls)

    composeRule.onNodeWithTag("transcript").performTouchInput { swipeDown(startY = 40f, endY = 220f) }
    composeRule.waitForIdle()
    assertTrue("Expected direct upward scroll on transcript to trigger older load", loadCalls >= 1)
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
