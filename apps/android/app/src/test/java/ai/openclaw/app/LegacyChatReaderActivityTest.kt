package ai.openclaw.app

import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.ui.chat.ChatReaderScrollController
import ai.openclaw.app.ui.chat.buildTimeline
import ai.openclaw.app.ui.chat.chatTimelineItemKey
import ai.openclaw.app.ui.chat.prepareChatHistory
import ai.openclaw.app.ui.chat.rememberChatReaderScrollController
import android.app.Application
import android.os.Bundle
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.lifecycle.lifecycleScope
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.util.concurrent.TimeUnit

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36], application = Application::class, qualifiers = "w360dp-h800dp-mdpi")
class LegacyChatReaderActivityTest {
  private val session = "gateway|scout|agent:scout:reading"
  private lateinit var reader: ChatReaderScrollController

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

  private fun advanceFrames() {
    shadowOf(Looper.getMainLooper()).idleFor(1, TimeUnit.SECONDS)
  }

  @Suppress("DEPRECATION")
  private fun readerSnapshot(value: Any?): ArrayList<*>? =
    when (value) {
      is Bundle -> value.keySet().firstNotNullOfOrNull { readerSnapshot(value.get(it)) }
      is State<*> -> readerSnapshot(value.value)
      is ArrayList<*> -> if (value.getOrNull(1) == session) value else value.firstNotNullOfOrNull(::readerSnapshot)
      else -> null
    }
}
