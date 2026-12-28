package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatHistoryPaging
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.chat.ChatMessageProvenance
import ai.openclaw.app.chat.ChatPendingToolCall
import ai.openclaw.app.chat.ChatToolActivity
import ai.openclaw.app.chat.reconcileMessageIds
import ai.openclaw.app.ui.design.ClawDesignTheme
import android.app.Application
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithText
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
  fun cachedLookalikeDoesNotReplaceTheSavedEntryWhenLiveHistoryArrives() = checkCacheToLiveRestore(savedOffline = false)

  @Test
  fun offlineReadingPlaceSurvivesLiveHistoryWithNewKeysAndRows() = checkCacheToLiveRestore(savedOffline = true)

  private fun checkCacheToLiveRestore(savedOffline: Boolean) {
    val original = (1..30).map { if (savedOffline) row(it).copy(entryId = null) else row(it) }
    val loaded =
      (1..45).map { index ->
        val message = if (!savedOffline && index == 32) row(20).copy(entryId = "entry-32") else row(index)
        message.copy(id = "loaded-$index")
      }
    val cached =
      if (savedOffline) {
        original.map { it.copy(id = "cached-" + it.id) }
      } else {
        loaded.drop(20).map { it.copy(entryId = null) }
      }
    var restarted = false
    var live by mutableStateOf(false)
    val restoration =
      pausedReader(fromCache = { (savedOffline || restarted) && !live }) {
        when {
          !restarted -> original
          live -> loaded
          else -> cached
        }
      }

    restarted = true
    restoration.emulateSavedInstanceStateRestore()
    composeRule.waitForIdle()
    composeRule.runOnIdle { live = true }
    composeRule.waitForIdle()

    composeRule.runOnIdle { assertEquals(25, reader.listState.firstVisibleItemIndex) }
    composeRule.onNodeWithText("Message 19").assertIsDisplayed()
  }

  @Test
  fun explicitReadingWhileOfflineRetiresTheEarlierRestore() {
    val messages = (1..30).map { row(it) }
    var restarted = false
    var live by mutableStateOf(false)
    val restoration =
      pausedReader(fromCache = { restarted && !live }) {
        when {
          !restarted -> messages
          live -> messages + row(31)
          else -> messages.map { it.copy(entryId = null) }
        }
      }
    restarted = true
    restoration.emulateSavedInstanceStateRestore()
    composeRule.runOnIdle { reader.navigation.launch(readerScope) { reader.listState.scrollToItem(5) } }
    composeRule.waitForIdle()
    val before = composeRule.onNodeWithText("Message 25").assertIsDisplayed().getUnclippedBoundsInRoot()
    composeRule.runOnIdle { live = true }
    composeRule.waitForIdle()
    val after = composeRule.onNodeWithText("Message 25").assertIsDisplayed().getUnclippedBoundsInRoot()
    assertEquals(before.top.value, after.top.value, 1f)
  }

  @Test
  fun restoreLoadsTheOlderPagesContainingTheSavedMessage() = checkOlderPageRestore(firstAvailable = 26, newest = 33, expectedLoads = 2, expectedRow = 20)

  @Test
  fun restoreContinuesPastThePageThatClampsTheSavedRowAtItsOldestEdge() {
    val original = (1..30).map { row(it) }
    checkCollapsedHistoryRestore(original, listOf(original.takeLast(10), original.takeLast(11), original))
  }

  @Test
  fun newerRowsCanPushTheSavedEntryPastAFullPage() = checkOlderPageRestore(firstAvailable = 26, newest = 55, expectedLoads = 2, expectedRow = 20)

  @Test
  fun offlineUserBoundaryStillRecognizesNewArrivalsInLiveHistory() = checkOlderPageRestore(firstAvailable = 26, newest = 55, expectedLoads = 2, expectedRow = 20, savedOffline = true)

  @Test
  fun restoredReaderStillOffersJumpWhenTheSavedPromptIsOutsideTheFirstPage() = checkOlderPageRestore(firstAvailable = 31, newest = 60, expectedLoads = 3, expectedRow = 20)

  @Test
  fun savedTurnBeyondTwoFullPagesAllowsRecoveryWithinTheNextWindow() {
    val original = (1..29).map { row(it) } + row(30, "user")
    val arrivals = (31..455).map { row(it) }
    val pages = listOf(arrivals.takeLast(200), arrivals.takeLast(400), original + arrivals)
    checkCollapsedHistoryRestore(original, pages)
  }

  @Test
  fun restoreFollowsByteLimitedAssistantOnlyPagesToTheSavedTurn() {
    val original = (1..29).map { row(it) } + row(30, "user")
    val arrivals = (31..150).map { row(it) }
    checkCollapsedHistoryRestore(original, listOf(arrivals.takeLast(80), arrivals, original + arrivals))
  }

  @Test
  fun restoredLiveEdgeFollowsIncomingRowsAfterADisjointRefresh() {
    var restarted = false
    var messages by mutableStateOf(listOf(row(80, "user")) + (81..95).map { row(it) })
    val restoration = StateRestorationTester(composeRule)
    restoration.setContent {
      val history = timeline(if (restarted) messages else listOf(row(1, "user"), row(2)))
      reader = rememberChatReaderScrollController("gateway|agent|session", history, false)
      LazyColumn(state = reader.listState, reverseLayout = true, modifier = Modifier.height(300.dp)) {
        items(history.items, key = ::chatTimelineItemKey) { item -> Text(chatTimelineItemKey(item), modifier = Modifier.height(60.dp)) }
      }
    }
    composeRule.waitForIdle()
    restarted = true
    restoration.emulateSavedInstanceStateRestore()
    composeRule.waitForIdle()
    composeRule.runOnIdle { messages = messages + (96..105).map { row(it) } }
    composeRule.waitForIdle()
    composeRule.onNodeWithText("message:row-105").assertIsDisplayed()
    composeRule.runOnIdle { assertEquals(0, reader.listState.firstVisibleItemIndex) }
  }

  @Test
  fun advancingCursorWithNoAdditionalMessagesStillReachesTheReadingRow() {
    val original = (1..30).map { row(it) }
    val tail = original.takeLast(8)
    checkCollapsedHistoryRestore(original, listOf(tail, tail, tail, original))
  }

  @Test
  fun cursorOnlyPageAfterFourMeasuredLoadsCanStillReachTheSavedMessage() {
    val original = (1..30).map { row(it) }
    val pages = listOf(3, 5, 7, 9, 10, 10, 30).map(original::takeLast)
    checkCollapsedHistoryRestore(original, pages)
  }

  @Test
  fun reconnectReplaysCursorOnlyPagesWithoutSpendingTheProbeBudgetTwice() {
    val original = (1..30).map { row(it) }
    val tail = original.takeLast(7)
    checkCollapsedHistoryRestore(original, listOf(tail, tail, tail, tail, original), disconnectAt = 3)
  }

  @Test
  fun historyWithoutUserTurnsGetsABoundedSearchBeyondTheSavedWindow() {
    val original = (1..30).map { row(it) }
    val newer = (31..110).map { row(it) }
    checkCollapsedHistoryRestore(original, listOf(newer.takeLast(40), newer, original + newer))
  }

  @Test
  fun retryAfterOlderPageFailureKeepsTheSavedPlace() {
    var restarted = false
    var failed by mutableStateOf(false)
    var retried by mutableStateOf(false)
    val original = (1..30).map { row(it) }
    val restoration =
      pausedReader(loadOlder = { failed = true }, loading = { failed }) {
        if (restarted && !retried) original.takeLast(7) else original
      }
    restarted = true
    restoration.emulateSavedInstanceStateRestore()
    composeRule.waitForIdle()
    composeRule.runOnIdle {
      assertTrue(failed)
      retried = true
      failed = false
    }
    composeRule.waitForIdle()
    composeRule.onNodeWithText("Message 20").assertIsDisplayed()
    composeRule.runOnIdle { assertEquals(10, reader.listState.firstVisibleItemIndex) }
  }

  @Test
  fun disconnectWhilePagingResumesFromTheReopenedHistoryWindow() {
    var restarted = false
    var offline by mutableStateOf(false)
    var loads by mutableStateOf(0)
    val original = (1..30).map { row(it) }
    val restoration =
      pausedReader(
        loadOlder = {
          loads++
          if (loads == 1) offline = true
        },
        fromCache = { offline },
      ) { if (restarted && loads < 2) original.takeLast(7) else original }
    restarted = true
    restoration.emulateSavedInstanceStateRestore()
    composeRule.waitForIdle()
    composeRule.runOnIdle {
      assertEquals(1, loads)
      offline = false
    }
    composeRule.waitForIdle()
    assertEquals(2, loads)
    composeRule.onNodeWithText("Message 20").assertIsDisplayed()
  }

  @Test
  fun jumpFromCacheFollowsNewRepliesAfterTheOldPromptLeavesTheWindow() {
    val original = listOf(row(1, "user")) + (2..30).map { row(it) }
    var cached by mutableStateOf(true)
    var live by mutableStateOf(listOf(row(60, "user")) + (61..80).map { row(it) })
    val restoration = pausedReader(fromCache = { cached }) { if (cached) original else live }
    restoration.emulateSavedInstanceStateRestore()
    composeRule.waitForIdle()
    composeRule.runOnIdle { reader.jumpToLatest() }
    composeRule.waitForIdle()
    composeRule.runOnIdle { cached = false }
    composeRule.waitForIdle()
    composeRule.runOnIdle { live = live + (81..91).map { row(it) } }
    composeRule.waitForIdle()
    composeRule.onNodeWithText("Message 91").assertIsDisplayed()
    composeRule.runOnIdle { assertEquals(0, reader.listState.firstVisibleItemIndex) }
  }

  @Composable
  private fun MediaRows(
    history: ChatTimeline,
    imageHeight: Int,
  ) {
    ClawDesignTheme {
      CompositionLocalProvider(LocalChatReaderNavigation provides reader.navigation) {
        LazyColumn(state = reader.listState, reverseLayout = true, modifier = Modifier.height(300.dp)) {
          items(history.items, key = ::chatTimelineItemKey) { item ->
            check(item is ChatTimelineItem.Message)
            ChatReaderItem(chatTimelineItemKey(item)) {
              androidx.compose.foundation.layout.Column(Modifier.measureChatTextTail(LocalChatReaderRow.current)) {
                item.message.content.forEachIndexed { index, part ->
                  if (part.type == "image") {
                    val height = if (index == 0) 120 else imageHeight
                    if (height > 0) Text("Inline image", modifier = Modifier.height(height.dp))
                  } else {
                    ChatMessageTextSurface(user = false) { Text(checkNotNull(part.text), modifier = Modifier.height(60.dp)) }
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  @Test
  fun liveReplyKeepsItsTextVisibleWhenTheOfflineCopyOmitsATallImage() = checkLiveMediaRestore(leadingImage = false)

  @Test
  fun liveTextBetweenImagesKeepsItsPositionThroughOfflineRestoreAndReconnect() = checkLiveMediaRestore(leadingImage = true)

  private fun checkLiveMediaRestore(leadingImage: Boolean) {
    val messages = (1..30).map { row(it) }
    val image = ChatMessageContent(type = "image", base64 = "YQ==")
    val live = messages.map { if (it.id == "row-25") it.copy(content = listOfNotNull(image.takeIf { leadingImage }) + it.content + image) else it }
    val cached = messages.map { it.copy(id = "cache-" + it.id, entryId = null) }
    var restarted = false
    var reconnected by mutableStateOf(false)
    val restoration = StateRestorationTester(composeRule)
    restoration.setContent {
      val offline = restarted && !reconnected
      val history = timeline(if (offline) cached else live)
      reader = rememberChatReaderScrollController("gateway|agent|session", history, historyLoading = false, historyFromCache = offline)
      readerScope = rememberCoroutineScope()
      MediaRows(history, 390)
    }
    val offset = with(composeRule.density) { 390.dp.roundToPx() + 19 }
    composeRule.runOnIdle { reader.navigation.launch(readerScope) { reader.listState.scrollToItem(5, offset) } }
    composeRule.waitForIdle()

    fun textTop() =
      composeRule
        .onNodeWithText("Message 25")
        .assertIsDisplayed()
        .getUnclippedBoundsInRoot()
        .top.value
    val before = textTop()
    restarted = true
    restoration.emulateSavedInstanceStateRestore()
    composeRule.waitForIdle()
    assertEquals(before, textTop(), 1f)
    assertEquals(19, reader.listState.firstVisibleItemScrollOffset)
    composeRule.runOnIdle { reconnected = true }
    composeRule.waitForIdle()
    assertEquals(before, textTop(), 1f)
    assertEquals(offset, reader.listState.firstVisibleItemScrollOffset)
  }

  @Test
  fun removingAPartlyVisibleTrailingImageKeepsTextAboveNewerRows() {
    val cached = (1..30).map { row(it).copy(entryId = null) }
    val live = cached.map { if (it.id == "row-25") it.copy(id = "live", entryId = "entry", content = it.content + ChatMessageContent(type = "image", base64 = "YQ==")) else it }
    var offline = false
    val restoration = StateRestorationTester(composeRule)
    restoration.setContent {
      val history = timeline(if (offline) cached else live)
      reader = rememberChatReaderScrollController("thread", history, historyLoading = false, historyFromCache = offline)
      readerScope = rememberCoroutineScope()
      MediaRows(history, 120)
    }

    fun top() =
      composeRule
        .onNodeWithText("Message 25")
        .assertIsDisplayed()
        .getUnclippedBoundsInRoot()
        .top.value
    composeRule.runOnIdle { reader.navigation.launch(readerScope) { reader.listState.scrollToItem(5, 19) } }
    composeRule.waitForIdle()
    val before = top()
    offline = true
    restoration.emulateSavedInstanceStateRestore()
    composeRule.waitForIdle()
    assertEquals(before, top(), 1f)
    composeRule.onNodeWithText("Message 26").assertIsDisplayed()
  }

  @Test
  fun manuallyChosenCachedImageMessageKeepsItsPlaceWhenLiveRowsAndNewRepliesArrive() = checkManualMediaRestore(0, false)

  @Test
  fun manuallyChosenCachedTextSurvivesATallImageOnTheNextPage() = checkManualMediaRestore(390, true)

  @Test
  fun cachedTextSurroundedByTwoImagesKeepsItsOwnReadingPosition() = checkManualMediaRestore(390, true, leadingImage = true)

  private fun checkManualMediaRestore(
    imageHeight: Int,
    needsOlderPage: Boolean,
    leadingImage: Boolean = false,
  ) {
    val original = (1..30).map { row(it) }
    val cached = original.map { it.copy(id = "cache-" + it.id, entryId = null) }
    val full =
      (1..36).map { index ->
        val item = row(index)
        val image = ChatMessageContent(type = "image", base64 = "YQ==")
        if (index != 25) item else item.copy(content = listOfNotNull(image.takeIf { leadingImage }) + item.content + image)
      }
    val loaded = reconcileMessageIds(cached, full)
    assertTrue(loaded[24].id != cached[24].id)
    var loads by mutableStateOf(0)
    var restarted = false
    var live by mutableStateOf(false)
    val restoration = StateRestorationTester(composeRule)
    restoration.setContent {
      val page =
        when {
          !restarted -> original
          !live -> cached
          needsOlderPage && loads == 0 -> loaded.takeLast(10)
          else -> loaded
        }
      val history = timeline(page)
      reader =
        rememberChatReaderScrollController(
          "gateway|agent|session",
          history,
          historyLoading = false,
          historyFromCache = restarted && !live,
          olderPagesLoaded = loads,
          onRestoreOlderHistory = if (live && needsOlderPage && loads == 0) ({ loads++ }) else null,
        )
      readerScope = rememberCoroutineScope()
      MediaRows(history, imageHeight)
    }
    composeRule.runOnIdle { reader.navigation.launch(readerScope) { reader.listState.scrollToItem(10) } }
    composeRule.waitForIdle()
    restarted = true
    restoration.emulateSavedInstanceStateRestore()
    composeRule.onNodeWithText("Message 20").assertIsDisplayed()
    composeRule.runOnIdle { reader.navigation.launch(readerScope) { reader.listState.scrollToItem(5, 19) } }
    composeRule.waitForIdle()
    val before = composeRule.onNodeWithText("Message 25").assertIsDisplayed().getUnclippedBoundsInRoot()
    composeRule.runOnIdle { live = true }
    composeRule.waitForIdle()
    val after = composeRule.onNodeWithText("Message 25").assertIsDisplayed().getUnclippedBoundsInRoot()
    assertEquals(before.top.value, after.top.value, 1f)
    assertEquals(if (needsOlderPage) 1 else 0, loads)
    val addedPixels = with(composeRule.density) { imageHeight.dp.roundToPx() }
    assertEquals(19 + addedPixels, reader.listState.firstVisibleItemScrollOffset)
  }

  @Test
  fun aFailedRestoreShowsTheRetryAndJumpWithoutManualScrolling() {
    var restarted = false
    var attempts by mutableStateOf(0)
    val original = (1..30).map { row(it) }
    val arrivals = (31..90).map { row(it) }
    val restoration = StateRestorationTester(composeRule)
    restoration.setContent {
      val page =
        when {
          !restarted -> original
          attempts < 2 -> arrivals
          else -> original + arrivals
        }
      val history = timeline(page)
      val failed = attempts == 1
      val paging = ChatHistoryPaging(hasOlder = attempts < 2, failed = failed)
      reader =
        rememberChatReaderScrollController(
          "gateway|agent|session",
          history,
          historyLoading = failed,
          onRestoreOlderHistory = if (paging.hasOlder) ({ attempts++ }) else null,
          olderRestoreFailed = failed,
        )
      readerScope = rememberCoroutineScope()
      ClawDesignTheme {
        LazyColumn(state = reader.listState, reverseLayout = true, modifier = Modifier.height(300.dp)) {
          items(history.items, key = ::chatTimelineItemKey) { item -> Text(chatTimelineItemKey(item), modifier = Modifier.height(60.dp)) }
          item(key = "history-older") {
            ChatHistoryOlderBoundary(paging, enabled = true, showBoundary = true) { checkNotNull(reader.retryReadingRestore).invoke() }
          }
        }
      }
    }
    composeRule.runOnIdle { reader.navigation.launch(readerScope) { reader.listState.scrollToItem(10) } }
    composeRule.waitForIdle()
    restarted = true
    restoration.emulateSavedInstanceStateRestore()
    composeRule.onNodeWithText("Load older messages").assertIsDisplayed()
    composeRule.onNodeWithText("Could not load messages. Try again.").assertIsDisplayed()
    composeRule.runOnIdle {
      assertTrue(reader.showJumpToLatest)
      checkNotNull(reader.retryReadingRestore).invoke()
    }
    composeRule.waitForIdle()
    assertEquals(2, attempts)
    composeRule.onNodeWithText("message:row-20").assertIsDisplayed()
  }

  @Test
  fun failedRestoreRetriesOnePageAndManualReadingCancelsRetry() {
    var restarted = false
    var failed by mutableStateOf(false)
    var attempts by mutableStateOf(0)
    val original = (1..30).map { row(it) }
    val restoration =
      pausedReader(
        loadOlder = {
          attempts++
          failed = true
        },
        loading = { failed },
      ) { if (restarted) original.takeLast(7) else original }
    restarted = true
    restoration.emulateSavedInstanceStateRestore()
    composeRule.waitForIdle()
    composeRule.runOnIdle {
      assertEquals(1, attempts)
      checkNotNull(reader.retryReadingRestore).invoke()
    }
    composeRule.waitForIdle()
    composeRule.runOnIdle {
      assertEquals(2, attempts)
      reader.navigation.pause()
    }
    composeRule.waitForIdle()
    composeRule.runOnIdle { assertTrue(reader.retryReadingRestore == null) }
  }

  @Test
  fun aNamespacedCallAndALiteralIdWithTheSamePresentationKeyHaveIndependentResults() {
    val disclosure = ChatToolDisclosure(null, null, 20, null)
    val read = "run:read" to "read"
    val other = "run:read" to "run:read"
    disclosure.toggle(read)
    assertEquals(setOf(read), disclosure.openResults)
    disclosure.toggle(other)
    disclosure.toggle(read)
    assertEquals(setOf(other), disclosure.openResults)
  }

  @Test
  fun aClippedPreviewDoesNotExposeCallsBeyondItsSavedCutoff() = checkClippedPreview(initial = 25)

  @Test
  fun fillingTheLastPreviewSlotSetsTheCutoffBeforeClipping() = checkClippedPreview(initial = 19)

  private fun checkClippedPreview(initial: Int) {
    val rows = (1..25).map { i -> row(i).copy(content = listOf(ChatMessageContent(type = "toolCall", toolActivity = ChatToolActivity("read-$i", "read", "report-$i", "done", false)))) }
    var history = timeline(rows.take(initial))
    val tools = ChatToolDisclosures { history }
    val group = history.items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    tools[group] = 20
    if (initial < 20) {
      history = timeline(rows.take(20))
      tools.reconcile()
    }
    history = timeline(rows.drop(5))
    val current = history.items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    val limit = checkNotNull(tools[current]).limit
    assertEquals(15, limit)
    assertEquals(
      "read-20",
      current.tools
        .take(limit)
        .last()
        .activity.toolCallId,
    )
  }

  @Test
  fun aProjectedTwentiethCallStaysVisibleWhenOlderCallsJoin() = checkProjectedPreview(settled = false)

  @Test
  fun thePreviewKeepsTheSameCallWhenItGainsARunId() = checkProjectedPreview(settled = true)

  @Test
  fun onlyAnUnambiguousUnscopedCutoffCanFollowASettledCall() {
    fun tool(
      run: String,
      id: String,
    ) = ChatTimelineTool("$run:$id", ChatToolActivity(id, "read", "report", "done", false))
    val calls = listOf(tool("one", "first"), tool("one", "shared"), tool("two", "shared"), tool("two", "report:last"))
    val group = ChatTimelineItem.ToolActivity("reports", calls)
    assertEquals(2, group.restoredToolLimit(2, ":shared"))
    assertEquals(3, group.restoredToolLimit(2, "two:shared"))
    assertEquals(2, group.restoredToolLimit(2, "one:report:last"))
    assertEquals(4, group.restoredToolLimit(2, ":report:last"))
  }

  private fun checkProjectedPreview(settled: Boolean) {
    fun history(
      first: Int,
      complete: Boolean = false,
    ) = prepareChatHistory(
      (first..if (complete) 25 else 24).map { i ->
        val call = ChatToolActivity("read-$i", "read", "report-$i", "done", false)
        row(i).copy(runId = if (i == 25) "run-25" else null, content = listOf(ChatMessageContent(type = "toolCall", toolActivity = call)))
      },
      "session",
      "session",
    )
    val saved = history(6)
    val live = listOf(ChatPendingToolCall("read-25", "read", startedAtMs = 25L))
    var shown by mutableStateOf(saved.buildTimeline(0, emptyList(), null))

    fun group() = shown.items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()

    fun lastVisible(): String? {
      val group = group()
      val limit = checkNotNull(reader.expandedTools[group]).limit
      val visible = group.tools.take(limit)
      return visible.last().activity.toolCallId
    }
    composeRule.setContent {
      reader = rememberChatReaderScrollController("session", shown, historyLoading = false)
      LazyColumn(state = reader.listState, reverseLayout = true, modifier = Modifier.height(300.dp)) {
        items(shown.items, key = ::chatTimelineItemKey) { Text(chatTimelineItemKey(it)) }
      }
    }
    composeRule.runOnIdle {
      reader.expandedTools[group()] = 20
      assertEquals("read-24", lastVisible())
      shown = saved.buildTimeline(0, live, null)
    }
    composeRule.runOnIdle {
      assertEquals("read-25", lastVisible())
      val last = group().tools.last()
      assertEquals(":read-25", last.key)
      shown = if (settled) history(1, complete = true).buildTimeline(0, emptyList(), null) else history(1).buildTimeline(0, live, null)
    }
    composeRule.runOnIdle {
      val last = group().tools.last()
      assertEquals(if (settled) "run-25:read-25" else ":read-25", last.key)
      assertEquals("read-25", lastVisible())
    }
  }

  @Test
  fun aNewOpenCallSurvivesGrowthAndClipping() = checkToolGrowth(rekey = false)

  @Test
  fun aNewOpenCallSurvivesConsecutiveRekeys() = checkToolGrowth(rekey = true)

  private fun checkToolGrowth(rekey: Boolean) {
    fun call(i: Int) = row(i).copy(content = listOf(ChatMessageContent(type = "toolCall", toolActivity = ChatToolActivity("read-$i", "read", "report-$i", "done", false))))
    val prompt = row(1, "user")
    val following = row(5, "user")
    var history by mutableStateOf(timeline(listOf(prompt, call(2), call(3), following)))

    fun group() = history.items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    composeRule.setContent {
      reader = rememberChatReaderScrollController("thread", history, historyLoading = false)
      LazyColumn(state = reader.listState, reverseLayout = true, modifier = Modifier.height(300.dp)) {
        items(history.items, key = ::chatTimelineItemKey) { Text(chatTimelineItemKey(it)) }
      }
    }
    composeRule.runOnIdle {
      reader.expandedTools[group()] = 20
      history = timeline((if (rekey) emptyList() else listOf(prompt, call(2))) + listOf(call(3), call(4), following))
    }
    val result = "read-4" to "read-4"
    composeRule.runOnIdle {
      checkNotNull(reader.expandedTools[group()]).toggle(result)
      history = timeline(listOf(call(4), following))
    }
    composeRule.runOnIdle { assertTrue(reader.expandedTools[group()]?.openResults?.contains(result) == true) }
  }

  @Test
  fun aPartialHistoryCannotTransferAnOpenToolToATimestampFreeLookalike() {
    val call = ChatMessageContent(type = "toolCall", toolActivity = ChatToolActivity("read", "read", "report", "done", false))
    val cached = listOf(1, 3).flatMap { listOf(row(it, "user"), row(it + 1).copy(content = listOf(call), timestampMs = null, entryId = null)) }
    val other = listOf(row(3, "user"), row(4).copy(content = listOf(call), timestampMs = null))
    checkToolPage(cached, other, "read", shouldStayOpen = false)
  }

  @Test
  fun aToolGroupKeepsItsSurvivingOpenCallWhenTheFirstCallLeavesTheWindow() {
    fun call(i: Int) = row(i).copy(content = listOf(ChatMessageContent(type = "toolCall", toolActivity = ChatToolActivity("read-$i", "read", "report-$i", "done", false))))
    val live = listOf(row(1, "user"), call(2), call(3), row(4, "user"))
    checkToolPage(live, live.takeLast(2), "read-3", shouldStayOpen = true)
  }

  private fun checkToolPage(
    initial: List<ChatMessage>,
    refreshed: List<ChatMessage>,
    call: String,
    shouldStayOpen: Boolean,
  ) {
    var history by mutableStateOf(timeline(initial))
    composeRule.setContent {
      reader = rememberChatReaderScrollController("thread", history, historyLoading = false)
      LazyColumn(state = reader.listState, reverseLayout = true, modifier = Modifier.height(300.dp)) {
        items(history.items, key = ::chatTimelineItemKey) { Text(chatTimelineItemKey(it)) }
      }
    }
    val group = history.items.filterIsInstance<ChatTimelineItem.ToolActivity>().last()
    assertTrue(group.tools.any { it.activity.toolCallId == call })
    composeRule.runOnIdle {
      reader.expandedTools[group] = 20
      checkNotNull(reader.expandedTools[group]).toggle(call to call)
      history = timeline(reconcileMessageIds(initial, refreshed))
    }
    composeRule.runOnIdle {
      val current = history.items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
      assertTrue(current.disclosureKey != group.disclosureKey)
      assertTrue(current.tools.any { it.activity.toolCallId == call })
      val opened = reader.expandedTools[current]
      assertEquals(shouldStayOpen, opened != null)
      if (shouldStayOpen) assertTrue((call to call) in checkNotNull(opened).openResults)
    }
  }

  @Test
  fun identicalCachedToolGroupsDoNotShareOpenResultsAcrossTurns() {
    val call = ChatMessageContent(type = "toolCall", toolActivity = ChatToolActivity("read", "read", "report", "done", false))
    val messages = listOf(1, 3).flatMap { listOf(row(it, "user").copy(entryId = null), row(it + 1).copy(content = listOf(call), timestampMs = null, entryId = null)) }
    var history by mutableStateOf(timeline(messages))
    composeRule.setContent {
      reader = rememberChatReaderScrollController("thread", history, historyLoading = false)
      LazyColumn(state = reader.listState, reverseLayout = true, modifier = Modifier.height(300.dp)) {
        items(history.items, key = ::chatTimelineItemKey) { Text(chatTimelineItemKey(it)) }
      }
    }
    val (second, first) = history.items.filterIsInstance<ChatTimelineItem.ToolActivity>()
    composeRule.runOnIdle {
      reader.expandedTools[first] = 20
      checkNotNull(reader.expandedTools[first]).toggle("read" to "read")
      assertEquals(null, reader.expandedTools[second])
      reader.expandedTools[second] = 20
      assertTrue(checkNotNull(reader.expandedTools[second]).openResults.isEmpty())
      reader.expandedTools.close(second)
      assertTrue(("read" to "read") in checkNotNull(reader.expandedTools[first]).openResults)
      history = timeline(messages.map { it.copy(id = "reload-" + it.id) })
    }
    composeRule.runOnIdle {
      history.items.filterIsInstance<ChatTimelineItem.ToolActivity>().forEach { assertEquals(null, reader.expandedTools[it]) }
    }
  }

  @Test
  fun openToolRowsAboveTheReadingAnchorSurviveOnlyForTheSameOwner() = checkOpenToolRows(Int.MAX_VALUE)

  @Test
  fun partialToolPreviewAboveTheReadingAnchorKeepsItsLastOpenResult() = checkOpenToolRows(20)

  @Test
  fun fullPreviewAboveTheReadingAnchorKeepsItsLastOpenResultWhenItGrowsPastTwenty() = checkOpenToolRows(20, last = 22)

  private fun checkOpenToolRows(
    limit: Int,
    last: Int = 24,
  ) {
    fun tool(index: Int) = row(index).copy(content = listOf(ChatMessageContent(type = "toolCall", toolActivity = ChatToolActivity("read-$index", "read", "report-$index", "done", false))))
    val rows = listOf(row(1, "user")) + (2..last).map(::tool) + row(25)
    val cached = rows.filterNot { it.id == "row-2" }.map { it.copy(id = "cache-" + it.id, entryId = null) }
    var live = false
    val group = prepareChatHistory(cached, "thread", "main").rows.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    var owner = "gateway|agent|thread"
    val restoration = StateRestorationTester(composeRule)
    restoration.setContent {
      val history = prepareChatHistory(if (live) rows else cached, "thread", "main").buildTimeline(0, emptyList(), null)
      reader = rememberChatReaderScrollController(owner, history, historyLoading = false)
      LazyColumn(state = reader.listState, reverseLayout = true, modifier = Modifier.height(300.dp)) {
        items(history.items, key = ::chatTimelineItemKey) { item ->
          val disclosure = (item as? ChatTimelineItem.ToolActivity)?.let { reader.expandedTools[it] }
          val expectedLast = if (limit == Int.MAX_VALUE) "read-24" else "read-22"
          if (
            item is ChatTimelineItem.ToolActivity && disclosure != null && ("read-22" to "read-22") in disclosure.openResults &&
            item.tools
              .take(disclosure.limit)
              .last()
              .activity.toolCallId == expectedLast
          ) {
            Text("Open report", modifier = Modifier.height(60.dp))
          } else {
            Text(chatTimelineItemKey(item), modifier = Modifier.height(60.dp))
          }
        }
      }
    }
    composeRule.runOnIdle {
      reader.expandedTools[group] = limit
      checkNotNull(reader.expandedTools[group]).toggle("read-22" to "read-22")
    }
    composeRule.onNodeWithText("Open report").assertIsDisplayed()
    restoration.emulateSavedInstanceStateRestore()
    composeRule.onNodeWithText("Open report").assertIsDisplayed()
    live = true
    restoration.emulateSavedInstanceStateRestore()
    composeRule.onNodeWithText("Open report").assertIsDisplayed()
    composeRule.runOnIdle {
      assertEquals(
        "message:row-25",
        reader.listState.layoutInfo.visibleItemsInfo
          .first()
          .key,
      )
    }
    owner = "other|agent|thread"
    restoration.emulateSavedInstanceStateRestore()
    composeRule.onNodeWithText("Open report").assertDoesNotExist()
  }

  @Test
  fun expandedToolsKeepTheVisibleCallWhenTheWorkKeyChangesAndOlderCallsJoin() = checkToolRestore(extra = 0)

  @Test
  fun limitedPreviewKeepsItsLastDisplayedCallWhenOlderCallsJoin() = checkToolRestore(extra = 5)

  @Test
  fun fullGroupKeepsItsVisibleCallWhenMoreResultsArriveBelowIt() = checkToolRestore(extra = 1, appended = 6, showAll = true)

  private fun checkToolRestore(
    extra: Int,
    appended: Int = 0,
    showAll: Boolean = false,
  ) {
    fun tool(index: Int) =
      row(index).copy(
        content = listOf(ChatMessageContent(type = "toolCall", toolActivity = ChatToolActivity("call-$index", "read", "file-$index", "done", false))),
      )
    val earlier = (1..9).map { row(it) }
    val last = 31 + extra + appended
    val later = listOf(row(last + 1), row(last + 2, "user")) + (last + 3..last + 11).map { row(it) }
    val prefix = earlier + row(10, "user")
    val live = prefix + (11..last).map(::tool) + later
    val cached = (prefix + (12..31 + extra).map(::tool) + later).map { it.copy(entryId = null, id = "cached-" + it.id) }
    var restarted = false
    var expandedWork by mutableStateOf(emptySet<String>())
    val restoration = StateRestorationTester(composeRule)
    restoration.setContent {
      val history = prepareChatHistory(if (restarted) live else cached, "session", "session")
      val timeline = history.buildTimeline(0, emptyList(), null, expandedWorkKeys = expandedWork)
      reader =
        rememberChatReaderScrollController(
          "gateway|agent|session",
          timeline,
          historyLoading = false,
          onRevealReadingItem = { saved ->
            val key = history.foldedReadingItem(saved)
            if (key != null) expandedWork = expandedWork + key
            key != null
          },
        )
      readerScope = rememberCoroutineScope()
      LazyColumn(state = reader.listState, reverseLayout = true, modifier = Modifier.height(300.dp)) {
        items(timeline.items, key = ::chatTimelineItemKey) { item ->
          androidx.compose.foundation.layout.Column {
            Text(chatTimelineItemKey(item), modifier = Modifier.height(60.dp))
            if (item is ChatTimelineItem.ToolActivity) {
              val disclosure = reader.expandedTools[item]
              if (disclosure != null) {
                item.tools.take(disclosure.limit).forEach { entry ->
                  val height = if (entry.identity in disclosure.openResults) 125.dp else 60.dp
                  Text(checkNotNull(entry.activity.detail), modifier = with(disclosure) { Modifier.measureToolHeight(entry.key).height(height) })
                }
              }
            }
          }
        }
      }
    }
    val history = prepareChatHistory(cached, "session", "session")
    val beforeKey = history.workSpans.single().key
    val start = history.buildTimeline(0, emptyList(), null, expandedWorkKeys = setOf(beforeKey))
    val group = start.items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    composeRule.runOnIdle {
      expandedWork = setOf(beforeKey)
      reader.expandedTools[group] = if (showAll) Int.MAX_VALUE else 20
      checkNotNull(reader.expandedTools[group]).toggle(group.tools[19].identity)
    }
    composeRule.waitForIdle()
    composeRule.runOnIdle { reader.navigation.launch(readerScope) { reader.listState.scrollToItem(start.items.indexOf(group), 37) } }
    composeRule.waitForIdle()
    composeRule.onNodeWithText("file-31").assertIsDisplayed()
    val before = composeRule.onNodeWithText("file-30").assertIsDisplayed().getUnclippedBoundsInRoot()
    restarted = true
    restoration.emulateSavedInstanceStateRestore()
    composeRule.waitForIdle()
    composeRule.onNodeWithText("file-31").assertIsDisplayed()
    val after = composeRule.onNodeWithText("file-30").assertIsDisplayed().getUnclippedBoundsInRoot()
    assertEquals(before.top.value, after.top.value, 1f)
    if (appended == 0) {
      assertEquals(37, reader.listState.firstVisibleItemScrollOffset)
    } else {
      assertTrue(reader.listState.firstVisibleItemScrollOffset > 37)
    }
  }

  @Test
  fun measuredDistanceToTheSavedPromptCanExceedTheSavedWindow() {
    val original = (1..29).map { row(it) } + row(30, "user")
    val loaded = original + (31..110).map { row(it) }
    checkCollapsedHistoryRestore(original, listOf(loaded.takeLast(82), loaded.takeLast(88), loaded))
  }

  @Test
  fun restoreOfAMissingEntryDoesNotWalkTheEntireTranscript() = checkOlderPageRestore(firstAvailable = 60, newest = 89, expectedLoads = 1, expectedRow = 89)

  @Test
  fun restoreContinuesWhenAnOlderPageOnlyExtendsCollapsedWork() {
    val original = (1..30).map { row(it) }
    val tail = (26..34).map { row(it) }
    val work = (21..25).map { row(it).copy(phase = "commentary") }
    val pages = listOf(work.takeLast(2) + tail, work + tail, original.take(20) + work + tail)

    assertEquals(timeline(pages[0]).items.map(::chatTimelineItemKey), timeline(pages[1]).items.map(::chatTimelineItemKey))
    checkCollapsedHistoryRestore(original, pages)
  }

  @Test
  fun restoreBudgetCountsCollapsedMessagesAfterTheSavedUserTurn() {
    val original = (1..29).map { row(it) } + row(30, "user")
    val work = (31..54).map { row(it).copy(phase = "commentary") } + row(55)
    val pages = listOf(25, 23, 21, 15).map { start -> original.drop(start - 1) + work }
    checkCollapsedHistoryRestore(original, pages)
  }

  @Test
  fun restoreLoadsThePageContainingTheCollapsedWorkKey() {
    val work = listOf(row(20).copy(phase = "commentary"), row(21).copy(phase = "commentary"), row(22))
    val tail = listOf(row(23, "user")) + (24..31).map { row(it) }
    val original = (1..18).map { row(it) } + row(19, "user") + work + tail
    val summary = timeline(original).items.single { it is ChatTimelineItem.WorkedSummary }
    checkCollapsedHistoryRestore(original, listOf(tail, original), chatTimelineItemKey(summary))
  }

  @Test
  fun closingRekeyedWorkAlsoClosesItsCachedCopy() = checkWorkRoundTrip(startCached = true)

  @Test
  fun workOpenedLiveStaysOpenInCacheUntilExplicitlyClosed() = checkWorkRoundTrip(startCached = false)

  private fun checkWorkRoundTrip(startCached: Boolean) {
    val live = listOf(row(1, "user"), row(2).copy(phase = "commentary"), row(3), row(4, "user"))
    val cache = live.map { it.copy(entryId = null, id = "cache-" + it.id) }

    fun summary(
      cached: Boolean,
      opened: Set<String>,
    ): ChatTimelineItem.WorkedSummary =
      prepareChatHistory(if (cached) cache else live, "session", "session")
        .buildTimeline(0, emptyList(), null, expandedWorkKeys = opened)
        .items
        .filterIsInstance<ChatTimelineItem.WorkedSummary>()
        .single()
    val first = summary(startCached, emptySet())
    val keys = first.toggleWorkKeys(emptySet())
    val second = summary(!startCached, keys)
    assertTrue(second.key != first.key && second.expanded)
    val closed = second.toggleWorkKeys(keys)
    assertTrue(closed.isEmpty())
    assertTrue(!summary(startCached, closed).expanded)
  }

  @Test
  fun anUntimedReplyKeepsItsPlaceWhenTheMissingPromptArrives() {
    val reply = row(2).copy(timestampMs = null, entryId = null)
    val selected = ChatTimelineItem.Message(reply)
    val state = ChatReaderState(readingItemKey = chatTimelineItemKey(selected), readingItemVersion = chatTimelineItemVersion(selected))
    val live = reconcileMessageIds(listOf(reply), listOf(row(1, "user"), reply.copy(id = "new", entryId = "entry")))
    assertEquals(reply.id, live.last().id)
    assertEquals(0, timeline(live).readingIndex(state, olderComplete = true))
  }

  @Test
  fun anUntimedImageReplyUsesItsPromptToFindTheOfflineText() {
    val reply = row(2).copy(timestampMs = null)
    val live = timeline(listOf(row(1, "user"), reply.copy(content = reply.content + ChatMessageContent(type = "image", base64 = "YQ=="))))
    val selected = live.items.first()
    val state = ChatReaderState(readingItemKey = chatTimelineItemKey(selected), readingItemVersion = chatTimelineItemVersion(selected), readingItemCanonicalVersion = chatTimelineItemCanonicalVersion(selected))
    val offline = reply.copy(id = "cached", entryId = null)
    assertEquals(-1, timeline(listOf(row(3, "user").copy(entryId = null), offline)).readingIndex(state))
    assertEquals(0, timeline(listOf(row(1, "user").copy(entryId = null), offline)).readingIndex(state))
  }

  @Test
  fun timestampFreeSummaryKeepsItsReconciledLocalIdentityWhenItGainsAnEntryId() {
    val cache =
      listOf(row(1, "user"), row(2).copy(phase = "commentary"), row(3), row(4, "user"))
        .map { it.copy(entryId = null, timestampMs = null) }
    val stored = timeline(cache).items.single { it is ChatTimelineItem.WorkedSummary }
    val state = ChatReaderState(readingItemKey = chatTimelineItemKey(stored), readingItemVersion = chatTimelineItemVersion(stored))
    val live = reconcileMessageIds(cache, cache.map { it.copy(id = "live-" + it.id, entryId = "entry-" + it.id) })
    val loaded = timeline(live)
    assertEquals(loaded.items.indexOfFirst { it is ChatTimelineItem.WorkedSummary }, loaded.readingIndex(state))
    check(stored is ChatTimelineItem.WorkedSummary)
    val keys = stored.toggleWorkKeys(emptySet())
    val expanded = prepareChatHistory(live, "session", "session").buildTimeline(0, emptyList(), null, expandedWorkKeys = keys)
    val summary = expanded.items.filterIsInstance<ChatTimelineItem.WorkedSummary>().single()
    assertTrue(summary.expanded)
    assertTrue(summary.toggleWorkKeys(keys).isEmpty())
  }

  @Test
  fun aTimestampFreeReplyDoesNotStopOnTheSameTextInANewerTurn() = checkRepeatedReply(timedPrompt = true)

  @Test
  fun anUntimedPromptStillDistinguishesRepeatedRepliesAcrossPages() = checkRepeatedReply(timedPrompt = false)

  @Test
  fun aClippedUntimedReplyCanGainItsPromptAndImageTogether() {
    val cached = row(2).copy(entryId = null, timestampMs = null)
    val selected = ChatTimelineItem.Message(cached)
    val state = ChatReaderState(readingItemKey = chatTimelineItemKey(selected), readingItemVersion = chatTimelineItemVersion(selected))
    val reply = cached.copy(id = "live-2", entryId = "entry-2", content = cached.content + ChatMessageContent(type = "image", base64 = "YQ=="))
    val live = reconcileMessageIds(listOf(cached), listOf(row(1, "user"), reply))
    assertTrue(live.last().id != cached.id)
    assertEquals(0, timeline(live).readingIndex(state, olderComplete = true))
  }

  @Test
  fun aCursorlessSnapshotCannotClaimAClippedReplyBeforeTheSavedPrompt() = checkClippedReplyBeforeSavedPrompt(paged = false)

  @Test
  fun aLaterPromptCannotProveThatTheFirstPageReachedTheClippedReply() = checkClippedReplyBeforeSavedPrompt(paged = true)

  private fun checkClippedReplyBeforeSavedPrompt(paged: Boolean) {
    fun message(index: Int) =
      when (index) {
        24, 29, 49 -> row(index, "user")
        20, 25, 50 -> row(index).copy(timestampMs = null, content = listOf(ChatMessageContent(text = "Done")))
        else -> row(index)
      }
    val cache = (1..30).map { message(it).copy(entryId = null) }
    val tail = reconcileMessageIds(cache, (21..60).map(::message))
    if (!paged) {
      checkCollapsedHistoryRestore(cache, listOf(tail), restoredKey = "message:row-60", finalPageComplete = false)
      return
    }
    val older = listOf(row(0, "user")) + (1..20).map { message(it).copy(id = "live-$it") }
    checkCollapsedHistoryRestore(cache, listOf(tail, older + tail), restoredKey = "message:row-60")
  }

  @Test
  fun aForwardedPromptCannotClaimAnIdenticalClippedReply() {
    val text = listOf(ChatMessageContent(text = "Done"))
    val forwarded = ChatMessageProvenance(kind = "inter_session", sourceTool = "sessions_send")
    val cache = (1..30).map { if (it == 20) row(it).copy(entryId = null, timestampMs = null, content = text) else row(it).copy(entryId = null) }
    val newer = (31..60).map { if (it == 50) row(it).copy(timestampMs = null, content = text, provenance = forwarded) else row(it) }
    val tail = reconcileMessageIds(cache, newer)
    val older = cache.map { it.copy(id = "live-" + it.id.removePrefix("row-"), entryId = "entry-" + it.id) }
    checkCollapsedHistoryRestore(cache, listOf(tail, older + tail), restoredKey = "message:live-20")
  }

  @Test
  fun cachedForwardedPromptsAndRepliesRemainDistinctWithOrWithoutImages() {
    val reply = row(2).copy(entryId = null, timestampMs = null)
    val prompt = reply.copy(provenance = ChatMessageProvenance(kind = "inter_session", sourceTool = "sessions_send"))
    for ((cached, other) in listOf(reply to prompt, prompt to reply)) {
      val item = timeline(listOf(cached)).items.single()
      val state = ChatReaderState(readingItemKey = chatTimelineItemKey(item), readingItemVersion = chatTimelineItemVersion(item))
      for (images in listOf(emptyList(), listOf(ChatMessageContent(type = "image", base64 = "YQ==")))) {
        val wrong = other.copy(id = "other", entryId = "other", content = other.content + images)
        val correct = cached.copy(id = "original", entryId = "original", content = cached.content + images)
        assertEquals(-1, timeline(listOf(wrong)).readingIndex(state, olderComplete = true))
        assertEquals(0, timeline(listOf(correct)).readingIndex(state, olderComplete = true))
      }
    }
  }

  @Test
  fun anUntimedReplyAfterAForwardedTurnKeepsItsOwnPrompt() {
    fun message(index: Int) =
      when (index) {
        1 -> row(index, "user")
        19, 49 -> row(index).copy(provenance = ChatMessageProvenance(kind = "inter_session", sourceTool = "sessions_send"))
        20, 50 -> row(index).copy(timestampMs = null, content = listOf(ChatMessageContent(text = "Done")))
        else -> row(index)
      }
    val cache = (1..30).map { message(it).copy(entryId = null) }
    val tail = reconcileMessageIds(cache, (31..60).map(::message))
    val older = (1..30).map { message(it).copy(id = "live-$it") }
    checkCollapsedHistoryRestore(cache, listOf(tail, older + tail), restoredKey = "message:live-20")
  }

  @Test
  fun aClippedReplyCannotUseTheLocalIdAdoptedByANewerTurn() = checkClippedReplies(withImage = false)

  @Test
  fun aClippedReplyCannotUseTheImageProjectionOfANewerTurn() = checkClippedReplies(withImage = true)

  @Test
  fun aLaterSavedPromptIdentifiesTheOlderClippedReply() = checkClippedReplies(withImage = false, laterPrompt = true)

  @Test
  fun aLaterSavedPromptIdentifiesTheOlderClippedImageReply() = checkClippedReplies(withImage = true, laterPrompt = true)

  private fun checkClippedReplies(
    withImage: Boolean,
    laterPrompt: Boolean = false,
  ) {
    fun message(index: Int): ChatMessage {
      if (index == 49 || (index == 29 && laterPrompt)) return row(index, "user")
      if (index != 20 && index != 50) return row(index)
      val text = ChatMessageContent(text = "Done")
      val content = if (withImage) listOf(text, ChatMessageContent(type = "image", base64 = "YQ==")) else listOf(text)
      return row(index).copy(timestampMs = null, content = content)
    }
    val cache =
      (1..30).map { index ->
        val entry = message(index)
        entry.copy(entryId = null, content = entry.content.filter { it.type == "text" })
      }
    val tail = reconcileMessageIds(cache, (31..60).map(::message))
    assertEquals(!withImage, cache[19].id == tail[19].id)
    val older = listOf(row(0, "user")) + (1..30).map { message(it).copy(id = "live-$it") }
    checkCollapsedHistoryRestore(cache, listOf(tail, older + tail), restoredKey = if (laterPrompt) "message:live-20" else "message:row-60")
  }

  private fun checkRepeatedReply(timedPrompt: Boolean) {
    fun message(i: Int) =
      when (i) {
        19, 49 -> row(i, "user").copy(timestampMs = i.toLong().takeIf { timedPrompt })
        20, 50 -> row(i).copy(timestampMs = null, content = listOf(ChatMessageContent(text = "Done")))
        else -> row(i)
      }
    val cache = (1..30).map { message(it).copy(entryId = null) }
    val tail = reconcileMessageIds(cache, (31..60).map(::message))
    val older = (1..30).map { message(it).copy(id = "live-$it") }
    checkCollapsedHistoryRestore(cache, listOf(tail, older + tail), restoredKey = "message:live-20")
  }

  @Test
  fun aDifferentTimestampFreeWorkSummaryCannotEndTheSavedRowSearch() {
    val cached =
      listOf(row(1, "user"), row(2).copy(phase = "commentary"), row(3), row(4, "user"))
        .map { it.copy(entryId = null, timestampMs = null) }
    val summary = timeline(cached).items.single { it is ChatTimelineItem.WorkedSummary }
    val saved = ChatReaderState(readingItemKey = chatTimelineItemKey(summary), readingItemVersion = chatTimelineItemVersion(summary))
    val other = timeline(cached.map { it.copy(id = "other-" + it.id, entryId = "entry-" + it.id) })
    assertEquals(-1, other.readingIndex(saved))
    assertTrue(timeline(cached).readingIndex(saved) >= 0)
  }

  @Test
  fun identicalCachedWorkSummariesStillOpenIndependently() {
    val messages =
      listOf(1, 4)
        .flatMap { index ->
          listOf(row(index, "user"), row(index + 1).copy(phase = "commentary"), row(index + 2).copy(content = listOf(ChatMessageContent(text = "Done"))))
        }.map { it.copy(entryId = null, timestampMs = null) }
    val history = prepareChatHistory(messages, "session", "session")
    val initial = history.buildTimeline(0, emptyList(), null)
    val summaries = initial.items.filterIsInstance<ChatTimelineItem.WorkedSummary>()
    assertEquals(2, summaries.size)
    assertEquals(chatTimelineItemVersion(summaries[0]), chatTimelineItemVersion(summaries[1]))
    for (summary in summaries) {
      val keys = summary.toggleWorkKeys(emptySet())
      val expanded = history.buildTimeline(0, emptyList(), null, expandedWorkKeys = keys)
      val opened = expanded.items.filterIsInstance<ChatTimelineItem.WorkedSummary>().single { it.expanded }
      assertEquals(summary.key, opened.key)
      assertTrue(opened.toggleWorkKeys(keys).isEmpty())
    }
  }

  @Test
  fun cachedWorkRestoresTheSummaryRatherThanItsIdenticalTerminalReply() {
    val work = listOf(row(20).copy(phase = "commentary"), row(21).copy(phase = "commentary"), row(22))
    val original = (1..18).map { row(it) } + row(19, "user") + work + row(23, "user") + (24..31).map { row(it) }
    val cached = original.map { it.copy(entryId = null, id = "cached-" + it.id) }
    val loaded = original + row(32, "user") + row(33)
    val cachedSummary = timeline(cached).items.single { it is ChatTimelineItem.WorkedSummary }
    val oldKey = chatTimelineItemKey(cachedSummary)
    val opened = prepareChatHistory(loaded, "session", "session").buildTimeline(0, emptyList(), null, expandedWorkKeys = setOf(checkNotNull(chatTimelineItemVersion(cachedSummary))))
    assertTrue(opened.items.any { chatTimelineItemKey(it) == "message:row-20" })
    val newKey = chatTimelineItemKey(timeline(loaded).items.single { it is ChatTimelineItem.WorkedSummary })
    assertTrue(oldKey != newKey)
    checkCollapsedHistoryRestore(cached, listOf(loaded), oldKey, newKey)
  }

  private fun timeline(messages: List<ChatMessage>) = prepareChatHistory(messages, "session", "session").buildTimeline(0, emptyList(), null)

  @Test
  fun aReplacementCursorCanReachTheSavedRowAfterTheSameTailReopens() {
    val full = (1..30).map { row(it) }
    val tail = full.takeLast(8)
    checkCollapsedHistoryRestore(full, listOf(tail, tail, full), reopen = true)
  }

  @Test
  fun repeatedWindowResetsConsumeTheExistingBoundedProbeBudget() {
    val full = (1..30).map { row(it) }
    checkCollapsedHistoryRestore(full, List(7) { full.takeLast(8) }, restoredKey = "message:row-30", reopen = true, expectedLoads = 5)
  }

  private fun checkCollapsedHistoryRestore(
    original: List<ChatMessage>,
    pages: List<List<ChatMessage>>,
    key: String = "message:row-20",
    restoredKey: String = key,
    disconnectAt: Int? = null,
    reopen: Boolean = false,
    expectedLoads: Int = pages.lastIndex,
    finalPageComplete: Boolean = true,
  ) {
    var restarted = false
    var reconnected by mutableStateOf(false)
    var loads by mutableStateOf(0)
    val restoration = StateRestorationTester(composeRule)
    restoration.setContent {
      val history = timeline(if (restarted) pages[loads] else original)
      val disconnected = !reconnected && loads == disconnectAt
      reader =
        rememberChatReaderScrollController(
          "gateway|agent|session",
          history,
          historyLoading = false,
          historyFromCache = disconnected,
          olderPagesLoaded = if (disconnected || reopen) 0 else loads,
          olderComplete = finalPageComplete && !disconnected && loads == pages.lastIndex,
          windowRevision = if (reopen) loads.toLong() else 0,
          onRestoreOlderHistory = if (!disconnected && loads < pages.lastIndex) ({ loads++ }) else null,
        )
      readerScope = rememberCoroutineScope()
      LazyColumn(state = reader.listState, reverseLayout = true, modifier = Modifier.height(300.dp)) {
        items(history.items, key = ::chatTimelineItemKey) { item ->
          Text(chatTimelineItemKey(item), modifier = Modifier.height(60.dp))
        }
      }
    }
    composeRule.runOnIdle { reader.navigation.launch(readerScope) { reader.listState.scrollToItem(10) } }
    composeRule.waitForIdle()
    composeRule.onNodeWithText(key).assertIsDisplayed()
    restarted = true
    restoration.emulateSavedInstanceStateRestore()
    composeRule.waitForIdle()

    if (disconnectAt != null) {
      composeRule.runOnIdle {
        assertEquals(disconnectAt, loads)
        loads = 0
        reconnected = true
      }
      composeRule.waitForIdle()
    }
    assertEquals(expectedLoads, loads)
    composeRule.onNodeWithText(restoredKey).assertIsDisplayed()
    composeRule.runOnIdle {
      val visible = reader.listState.layoutInfo.visibleItemsInfo
      assertEquals(restoredKey, visible[0].key)
    }
  }

  private fun checkOlderPageRestore(
    firstAvailable: Int,
    newest: Int,
    expectedLoads: Int,
    expectedRow: Int,
    savedOffline: Boolean = false,
  ) {
    var restarted = false
    var loads by mutableStateOf(0)

    fun message(index: Int) = row(index, if (index == 30) "user" else "assistant")

    val restoration =
      pausedReader(loadOlder = { loads++ }, fromCache = { savedOffline && !restarted }) {
        if (restarted) {
          (firstAvailable - loads * 5..newest).map { message(it).copy(id = "loaded-$it") }
        } else {
          (1..30).map { if (savedOffline) message(it).copy(entryId = null) else message(it) }
        }
      }
    restarted = true
    restoration.emulateSavedInstanceStateRestore()
    composeRule.waitForIdle()

    assertEquals(expectedLoads, loads)
    composeRule.runOnIdle {
      assertEquals(newest - expectedRow, reader.listState.firstVisibleItemIndex)
      assertEquals(expectedRow != newest, reader.showJumpToLatest)
    }
    composeRule.onNodeWithText("Message $expectedRow").assertIsDisplayed()
  }

  private lateinit var reader: ChatReaderScrollController
  private lateinit var readerScope: CoroutineScope

  private fun pausedReader(
    loadOlder: (() -> Unit)? = null,
    fromCache: () -> Boolean = { false },
    loading: () -> Boolean = { false },
    messages: () -> List<ChatMessage>,
  ): StateRestorationTester {
    val restoration = StateRestorationTester(composeRule)
    restoration.setContent {
      ClawDesignTheme {
        val timeline = prepareChatHistory(messages(), "session", "session").buildTimeline(0, emptyList(), null)
        reader =
          rememberChatReaderScrollController(
            "gateway|agent|session",
            timeline,
            loading(),
            historyFromCache = fromCache(),
            onRestoreOlderHistory = loadOlder,
          )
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
    return restoration
  }

  @Test
  fun pausedViewportSurvivesOlderPageRemotePromptAndRecreation() {
    var messages by mutableStateOf((1..30).map { row(it) })
    val restoration = pausedReader { messages }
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
