package ai.openclaw.app.chat

import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayErrorDetails
import ai.openclaw.app.gateway.GatewayHelloSummary
import ai.openclaw.app.gateway.GatewayRequestOutcomeUnknown
import ai.openclaw.app.gateway.GatewayRequestRejected
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
class ChatControllerHistoryCursorTest {
  private val key = "agent:main:cursor"

  private fun row(
    id: String,
    text: String = id,
    role: String = "assistant",
  ) = """{"role":"$role","content":"$text","__openclaw":{"id":"$id"}}"""

  private fun positioned(
    id: String,
    seq: Int,
    fields: String = "",
    source: String = "history",
  ) = """{"role":"assistant","content":"$id"$fields,"__openclaw":{"id":"$id","transcriptPosition":{"source":"$source","rawSeq":$seq}}}"""

  private fun page(
    rows: String,
    fields: String = "",
    sid: String = "physical",
  ) = """{"sessionId":"$sid","messages":[$rows],"defaults":{"modelProvider":"test","model":"model"}$fields}"""

  private fun event(message: String) = """{"sessionKey":"$key","agentId":"main","message":$message}"""

  private fun delta(
    rows: String,
    cursor: String = "d2",
    fields: String = "",
  ) = """{"kind":"delta","messages":[$rows],"deltaCursor":"$cursor","sessionInfo":{"sessionId":"physical","activeLeafEntryId":"tip"}$fields}"""

  private fun ChatController.invalidate() = handleGatewayEvent("sessions.changed", """{"sessionKey":"$key","agentId":"main","phase":"message"}""")

  @Test
  fun snapshotWithoutOlderCursorDoesNotProveOldestBoundary() =
    runTest {
      var response = page(row("bounded-tail"))
      val controller =
        backgroundScope.createChatController { method, _ ->
          if (method == "chat.history") response else emptyChatGatewayResponse(method)
        }
      controller.load(key)
      runCurrent()
      assertEquals(listOf("bounded-tail"), controller.messages.value.map { it.entryId })
      assertFalse(controller.historyPaging.value.hasOlder)
      assertFalse(controller.historyPaging.value.olderComplete)
      response = page(row("bounded-tail"), """, "hasMore":true, "totalMessages":500""")
      controller.refresh()
      runCurrent()
      assertFalse(controller.historyPaging.value.olderComplete)
      response = page(row("entire-history"), """, "hasMore":false, "deltaCursor":"d1"""")
      controller.refresh()
      runCurrent()
      assertTrue(controller.historyPaging.value.olderComplete)
      response = delta("")
      controller.invalidate()
      runCurrent()
      assertTrue(controller.historyPaging.value.olderComplete)
      controller.onDisconnected("test")
      assertFalse(controller.historyPaging.value.olderComplete)
    }

  private fun pageWithOlder(
    cursor: String,
    vararg rows: String,
  ) = page(rows.joinToString(","), """, "olderCursor":"$cursor"""")

  private fun TestScope.openChatAndLoadOlder(
    anchor: ((String) -> String)? = null,
    reply: suspend (cursor: String?, limit: Int) -> String,
  ): ChatController {
    val controller =
      backgroundScope.createChatController { method, raw ->
        if (method != "chat.history") return@createChatController emptyChatGatewayResponse(method)
        val request = chatControllerTestJson.parseToJsonElement(requireNotNull(raw)).jsonObject
        request["messageId"]?.jsonPrimitive?.content?.let { return@createChatController requireNotNull(anchor)(it) }
        reply(request["cursor"]?.jsonPrimitive?.content, request["limit"]?.jsonPrimitive?.int ?: 200)
      }
    controller.load(key)
    runCurrent()
    controller.loadHistoryPage(older = true)
    runCurrent()
    return controller
  }

  @Test
  fun configRefreshReloadsOlderPagesWithCurrentVisibilityAndDefaults() =
    runTest {
      val initial = listOf(positioned("between", 2), positioned("a", 3), positioned("old-tail", 4))
      var tail = CompletableDeferred(page(initial.joinToString(","), """, "olderCursor":"older", "deltaCursor":"old-cursor""""))
      val activity =
        """{"role":"assistant","content":"Task finished","__openclaw":{"id":"activity","transcriptPosition":{"source":"history","rawSeq":5,"activity":{"afterRawSeq":1,"scopeId":"task","startOrder":0}}}}"""
      val controller =
        openChatAndLoadOlder { cursor, _ ->
          when (cursor) {
            null -> tail.await()
            "older" -> page(positioned("reading-here", 1, """, "provider":"private", "model":"old-model""""))
            "fresh-older" -> page(listOf(positioned("reading-here", 1), positioned("between", 2)).joinToString(","))
            "fresh-cursor" -> delta(event(row("live")))
            else -> error("Unexpected cursor $cursor")
          }
        }
      val readingRow = controller.messages.value.first()
      assertEquals("old-model", readingRow.model)
      tail = CompletableDeferred()
      controller.handleGatewayEvent("config.changed", "{}")
      runCurrent()
      assertEquals(null, controller.defaultModelRef.value)
      val fresh = listOf(activity, positioned("a", 3))
      tail.complete(page(fresh.joinToString(","), """, "olderCursor":"fresh-older", "deltaCursor":"fresh-cursor"""").replace("test", "updated-provider"))
      runCurrent()
      assertEquals("updated-provider/model", controller.defaultModelRef.value)
      controller.invalidate()
      runCurrent()
      val refreshed = controller.messages.value
      assertEquals(listOf("reading-here", "activity", "between", "a", "live"), refreshed.map { it.entryId })
      assertEquals(readingRow.id, refreshed.first().id)
      assertEquals(null, refreshed.first().model)
      assertEquals(null, refreshed.first().provider)
      assertEquals("updated-provider/model", controller.defaultModelRef.value)
      assertTrue(controller.historyPaging.value.olderComplete)

      tail = CompletableDeferred(pageWithOlder("replacement-older", positioned("a", 3, source = "replacement")))
      controller.handleGatewayEvent("config.changed", "{}")
      runCurrent()
      assertEquals(listOf("a"), controller.messages.value.map { it.entryId })
      assertTrue(controller.historyPaging.value.hasOlder)
    }

  @Test
  fun configRefreshReconfirmsExhaustedHiddenPrefix() =
    runTest {
      val oldest = positioned("oldest-visible", 1001)
      var tail = pageWithOlder("initial", oldest)
      var reachedHiddenEnd = false
      val controller =
        openChatAndLoadOlder { cursor, _ ->
          if (cursor == "end") reachedHiddenEnd = true
          when (cursor) {
            null -> tail
            "initial", "end" -> page("")
            "hidden-1" -> pageWithOlder("end")
            else -> error("Unexpected cursor $cursor")
          }
        }
      tail = pageWithOlder("hidden-1", oldest, positioned("fresh-tail", 1002))
      controller.handleGatewayEvent("config.changed", "{}")
      runCurrent()
      assertTrue(reachedHiddenEnd)
      assertEquals(listOf("oldest-visible", "fresh-tail"), controller.messages.value.map { it.entryId })
      assertTrue(controller.historyPaging.value.olderComplete)
    }

  @Test
  fun failedSettingsRefreshRetriesWithoutUsingRetiredPagingCursors() =
    runTest {
      var attempts = 0
      val recoveryReads = mutableListOf<String?>()
      val controller =
        openChatAndLoadOlder { cursor, _ ->
          recoveryReads += cursor
          if (cursor == null) {
            attempts++
            return@openChatAndLoadOlder when (attempts) {
              1 -> page(positioned("tail", 5), """, "olderCursor":"initial", "deltaCursor":"retired-delta"""")
              2 -> error("Initial read timed out")
              else -> page(positioned("tail", 5), """, "olderCursor":"middle", "deltaCursor":"fresh-delta"""")
            }
          }
          if (cursor == "last" && attempts == 4) return@openChatAndLoadOlder """{"windowReset":true}"""
          when (cursor) {
            "initial" -> pageWithOlder("retired", positioned("reading-here", 3), positioned("middle", 4))
            "retired" -> page(positioned("stale", 2))
            "retired-delta" -> delta("")
            "middle" -> pageWithOlder("last", positioned("middle", 4))
            "last" -> if (attempts == 3) error("Older read timed out") else pageWithOlder("start", row("unavailable"))
            "start" -> page(positioned("earlier", 2))
            else -> error("Unexpected cursor $cursor")
          }
        }
      recoveryReads.clear()
      controller.handleGatewayEvent("config.changed", "{}")
      runCurrent()
      controller.loadHistoryPage(older = true)
      runCurrent()
      assertEquals(listOf("reading-here", "middle", "tail"), controller.messages.value.map { it.entryId })
      assertTrue(controller.historyPaging.value.failed)
      controller.loadHistoryPage(older = true)
      runCurrent()
      assertEquals(listOf("earlier", "unavailable", "middle", "tail"), controller.messages.value.map { it.entryId })
      assertTrue(controller.historyPaging.value.olderComplete)
      assertFalse("Recovery used a retired history cursor in $recoveryReads", "retired" in recoveryReads || "retired-delta" in recoveryReads)
    }

  @Test
  fun refreshKeepsLoadedOlderRowsWithoutADeltaCursor() =
    runTest {
      val rows = (1..240).map { row("note-$it") }
      val controller =
        openChatAndLoadOlder { cursor, limit ->
          // The refreshed tail fits only 210 rows within its byte budget.
          if (cursor != null) {
            page(rows.take(cursor.toInt()).takeLast(limit).joinToString(","))
          } else {
            val tail = rows.takeLast(limit.coerceAtMost(210))
            page(tail.joinToString(","), """, "olderCursor":"${rows.size - tail.size}"""")
          }
        }
      val marker = controller.messages.value.first()
      assertEquals("note-1", marker.entryId)
      controller.refresh()
      runCurrent()
      val refreshed = controller.messages.value
      assertEquals(marker.id, refreshed.first().id)
      assertEquals(240, refreshed.size)
      assertTrue(controller.historyPaging.value.olderComplete)
    }

  @Test
  fun refreshKeepsLoadedRangeAcrossLateInserts() = checkLoadedRangeAcrossLateInserts { row(it) }

  @Test
  fun refreshKeepsImportedBoundaryWithAPositionedLocalRow() = checkLoadedRangeAcrossLateInserts { id -> if (id == "note-550") positioned(id, 1) else row(id) }

  private fun checkLoadedRangeAcrossLateInserts(renderRow: (String) -> String) =
    runTest {
      val ids = (1..600).map { "note-$it" }.toMutableList()

      fun slice(
        start: Int,
        end: Int,
      ): String {
        val older = if (start > 0) """, "olderCursor":"before:${ids[start]}"""" else """, "hasMore":false"""
        val newer = if (end < ids.size) """, "newerCursor":"after:${ids[end - 1]}"""" else ""
        return page(ids.subList(start, end).joinToString(",", transform = renderRow), older + newer)
      }
      val controller =
        openChatAndLoadOlder(anchor = { id -> ids.indexOf(id).let { slice(it, it + 1) } }) { cursor, limit ->
          if (cursor != null && cursor.startsWith("after:")) {
            val start = ids.indexOf(cursor.removePrefix("after:")) + 1
            slice(start, (start + limit).coerceAtMost(ids.size))
          } else {
            val end = cursor?.let { ids.indexOf(it.removePrefix("before:")) } ?: ids.size
            slice((end - limit).coerceAtLeast(0), end)
          }
        }
      val loaded = controller.messages.value
      assertEquals(ids.drop(200), loaded.map { it.entryId })
      ids.add(201, "late-import")
      ids.add("note-601")
      controller.refresh()
      runCurrent()
      val refreshed = controller.messages.value
      assertEquals(ids.drop(200), refreshed.map { it.entryId })
      assertEquals(loaded.first().id, refreshed.first().id)
      controller.loadHistoryPage(older = true)
      runCurrent()
      assertEquals(ids, controller.messages.value.map { it.entryId })
    }

  @Test
  fun refreshStopsWhenAMixedOlderPageContainsTheLoadedBoundary() = checkMixedPageRefresh(listOf(201, 203, 204), appended = 3, firstLoaded = 200)

  @Test
  fun refreshBatchesImportedRowsBetweenAdjacentLocalPositions() = checkMixedPageRefresh(listOf(201, 302), appended = 101, firstLoaded = 201)

  @Test
  fun refreshKeepsTheOlderCursorAfterABackdatedImport() = checkMixedPageRefresh(listOf(101, 103, 202), appended = 101, firstLoaded = 101, initialSize = 500, expectedReads = 3) { add(150, "backdated") }

  @Test
  fun byteLimitedImportedBatchesKeepTheOldBoundary() = checkMixedPageRefresh(listOf(2, 4, 5, 15), appended = 5, firstLoaded = 2, initialSize = 17, pageCap = 8, expectedReads = 4) { add(5, "backdated") }

  @Test
  fun rewrittenImportedPrefixLeavesTheNextOlderPageAvailable() = checkMixedPageRefresh(listOf(100, 201), appended = 101, firstLoaded = 100, initialSize = 499, expectedReads = 3) { subList(100, 199).clear() }

  @Test
  fun exhaustedImportedHistoryBatchesBackdatedRows() = checkMixedPageRefresh(emptyList(), appended = 0, firstLoaded = 1, initialSize = 16, pageCap = 8) { addAll(4, listOf("late-a", "late-b", "late-c", "late-d")) }

  private fun checkMixedPageRefresh(
    localNotes: List<Int>,
    appended: Int,
    firstLoaded: Int,
    initialSize: Int = 600,
    pageCap: Int = Int.MAX_VALUE,
    expectedReads: Int = 2,
    rewrite: MutableList<String>.() -> Unit = {},
  ) = runTest {
    val ids = (1..initialSize).map { "note-$it" }.toMutableList()
    val positions = localNotes.mapIndexed { index, note -> "note-$note" to index + 1 }.toMap()
    var olderReads = 0
    val controller =
      openChatAndLoadOlder { cursor, limit ->
        val end = cursor?.let(ids::indexOf) ?: ids.size
        val start = (end - minOf(limit, pageCap)).coerceAtLeast(0)
        val pageIds = ids.subList(start, end)
        if (cursor != null) olderReads++
        val fields = if (start > 0) """, "olderCursor":"${ids[start]}"""" else """, "hasMore":false"""
        page(pageIds.joinToString(",") { id -> positions[id]?.let { positioned(id, it) } ?: row(id) }, fields)
      }
    assertEquals(ids.takeLast(2 * minOf(200, pageCap)), controller.messages.value.map { it.entryId })
    olderReads = 0
    ids.rewrite()
    ids.addAll((initialSize + 1..initialSize + appended).map { "note-$it" })
    controller.refresh()
    runCurrent()
    val loaded = controller.messages.value.map { it.entryId }
    assertEquals("First loaded row", "note-$firstLoaded", loaded.first())
    assertEquals(ids.drop(firstLoaded - 1), loaded)
    assertEquals(expectedReads, olderReads)
    assertEquals(firstLoaded > 1, controller.historyPaging.value.hasOlder)
    assertEquals(firstLoaded == 1, controller.historyPaging.value.olderComplete)
    controller.loadHistoryPage(older = true)
    runCurrent()
    assertEquals(ids, controller.messages.value.map { it.entryId })
  }

  @Test
  fun reopenedSettingsReadKeepsItsRequestedWindowSize() =
    runTest {
      fun rows(range: IntRange) = range.joinToString(",") { positioned("note-$it", it) }
      val tails = ArrayDeque(listOf(205 to "initial", 406 to "stale", 406 to "reopened"))
      val controller =
        openChatAndLoadOlder { cursor, limit ->
          if (cursor == null) {
            val (end, older) = tails.removeFirst()
            return@openChatAndLoadOlder pageWithOlder(older, rows((end - limit + 1)..end))
          }
          when (cursor) {
            "initial" -> page(rows(1..5))
            "stale" -> """{"windowReset":true}"""
            "reopened" -> page(rows(1..201))
            else -> error("Unexpected cursor $cursor")
          }
        }
      controller.handleGatewayEvent("config.changed", "{}")
      runCurrent()
      assertEquals((1..406).map { "note-$it" }, controller.messages.value.map { it.entryId })
      assertTrue(controller.historyPaging.value.olderComplete)
    }

  @Test
  fun deltaRetainsSnapshotRowsIdentityDefaultsAndEmptyMetadata() =
    runTest {
      val requests = mutableListOf<JsonObject>()
      var response = page(row("a"), """, "deltaCursor":"d1", "olderCursor":"o1"""")
      val controller =
        backgroundScope.createChatController { method, params ->
          if (method != "chat.history") {
            emptyChatGatewayResponse(method)
          } else {
            requests += chatControllerTestJson.parseToJsonElement(requireNotNull(params)).jsonObject
            response
          }
        }
      controller.load(key)
      runCurrent()
      val id =
        controller.messages.value
          .single()
          .id
      assertNotEquals(
        controller.messages.value
          .single()
          .entryId,
        id,
      )
      response = delta("", fields = """, "inFlightRun":{"runId":"remote","text":"still working"}""")
      controller.refresh()
      runCurrent()
      assertEquals(listOf("a"), controller.messages.value.map { it.entryId })
      assertEquals(
        id,
        controller.messages.value
          .single()
          .id,
      )
      assertEquals("physical", controller.sessionId.value)
      assertEquals("test/model", controller.defaultModelRef.value)
      assertEquals("still working", controller.streamingAssistant.value?.text)
      assertTrue(controller.historyPaging.value.hasOlder)
      response = delta(listOf(event(row("a", "updated")), event(row("b"))).joinToString(","), "d3")
      controller.invalidate()
      runCurrent()
      assertEquals(listOf("a", "b"), controller.messages.value.map { it.entryId })
      assertEquals(
        "updated",
        controller.messages.value
          .first()
          .content
          .single()
          .text,
      )
      assertEquals(
        id,
        controller.messages.value
          .first()
          .id,
      )
      assertEquals(listOf(null, "d1", "d2"), requests.map { it["cursor"]?.jsonPrimitive?.content })
    }

  private val noteText = """{"type":"text","text":"Same text"}"""

  private fun savedNote(
    item: String,
    content: String = noteText,
  ) = """{"role":"assistant","content":[$content],"openclawStreamFallback":{"source":"segment","itemId":"$item"},"__openclaw":{"id":"message-1"}}"""

  private val galleryImages = (1..5).map { """{"type":"image","url":"/media/proof-$it.png","mimeType":"image/png"}""" }

  private fun TestScope.resetLiveNote(
    live: String,
    history: String,
    nextDelta: CompletableDeferred<String>? = null,
  ): Pair<ChatMessage, ChatController> {
    val reset = CompletableDeferred<String>()
    val controller =
      backgroundScope.createChatController { method, params ->
        if (method != "chat.history") return@createChatController emptyChatGatewayResponse(method)
        val request = chatControllerTestJson.parseToJsonElement(requireNotNull(params)).jsonObject
        when (request["cursor"]?.jsonPrimitive?.content) {
          null -> if (reset.isCompleted) page(history, """, "deltaCursor":"d2"""") else page("", """, "deltaCursor":"d1"""")
          "d1" -> reset.await()
          "d2" -> requireNotNull(nextDelta).await()
          else -> error("unexpected cursor")
        }
      }
    controller.load(key)
    runCurrent()
    controller.handleGatewayEvent("session.message", event(live))
    runCurrent()
    val pending = controller.messages.value.single()
    assertFalse(pending.isSyntheticDisplay)
    reset.complete("""{"kind":"reset"}""")
    runCurrent()
    return pending to controller
  }

  @Test
  fun onlyASingleSignedProgressNoteKeepsItsLiveIdAfterCursorReset() =
    runTest {
      fun displayedNote(
        blocks: String,
        extra: String,
      ) = """{"role":"assistant","phase":"commentary","display":true,"content":[$blocks],"__openclaw":{"id":"message-1"}$extra}"""

      fun checkHandoff(
        blocks: String,
        history: String,
        vararg items: String?,
        extra: String = "",
      ) {
        val (pending, controller) = resetLiveNote(displayedNote(blocks, extra), history)
        val saved = controller.messages.value
        assertEquals(items.toList(), saved.map { it.streamFallbackItemId })
        assertEquals(items.map { it != null }, saved.map { it.isSyntheticDisplay })
        assertEquals(items.size, saved.map { it.id }.distinct().size)
        val visible = saved.filter { it.content.isNotEmpty() }
        assertTrue(visible.isNotEmpty())
        if (visible.size == 1) {
          val material = pending.content.filterNot { it.type == "text" && it.text.isNullOrBlank() }
          assertEquals(material, visible.single().content)
          assertEquals(pending.id, visible.single().id)
        } else {
          assertNull(pending.streamFallbackItemId)
          assertTrue(saved.none { it.isSyntheticDisplay && it.id == pending.id })
        }
      }

      fun signed(
        item: String,
        text: String = "Same text",
      ) = """{"type":"text","text":"$text","textSignature":"{\"v\":1,\"id\":\"$item\"}"}"""
      val first = signed("a")
      val second = signed("b")
      val image = """{"type":"image","url":"/media/proof.png","mimeType":"image/png"}"""
      val separateImage = """{"role":"assistant","content":[$image],"__openclaw":{"id":"message-1"}}"""
      val a = savedNote("a")
      val b = savedNote("b")
      val withImage = savedNote("a", "$noteText,$image")
      checkHandoff(first, a, "a")
      checkHandoff("$first,$second", "$a,$b", "a", "b")
      checkHandoff("$first,$image", withImage, "a")
      checkHandoff("$first,$image,$first", savedNote("a", "$noteText,$image,$noteText"), "a")
      checkHandoff("$image,$first", "$a,$separateImage", "a", null)
      checkHandoff("$first,$image,$second", "$withImage,$b", "a", "b")
      val secondImage = """{"type":"image","url":"/media/second.png","mimeType":"image/png"}"""
      val blank = """{"type":"text","text":""}"""
      val space = """{"type":"text","text":" \t"}"""
      val signedBlank = signed("b", " ")
      val completed = ",\"stopReason\":\"stop\""
      val gallery = "$first,$image,$secondImage"
      val savedGallery = savedNote("a", "$noteText,$image,$secondImage")
      val thinking = """{"type":"thinking","thinking":"placeholder"}"""
      val images = galleryImages.joinToString(",")
      val savedImages = savedNote("a", "$noteText,$images")
      checkHandoff("$thinking,$first,$images", "$savedImages,${displayedNote(thinking, completed)}", "a", null, extra = completed)
      val blankAnswer = """{"type":"text","text":"","textSignature":"{\"v\":1,\"id\":\"a\",\"phase\":\"final_answer\"}"}"""
      val finalGallery = "$thinking,$blankAnswer,$images"
      checkHandoff(finalGallery, "$a,${displayedNote(finalGallery, completed)}", "a", null, extra = completed)
      val reasoning = """{"type":"reasoning","text":""}"""
      val redacted = """{"type":"redacted_thinking","data":"placeholder"}"""
      checkHandoff("$first,$reasoning,$image,$redacted,$secondImage", savedGallery, "a", extra = completed)
      val file = """{"type":"file","fileName":"sample.pdf","url":"/media/sample.pdf"}"""
      checkHandoff("$first,$file,$image", "$withImage,${displayedNote(file, completed)}", "a", null, extra = completed)
      checkHandoff("$gallery,$blank", savedGallery, "a", extra = completed)
      checkHandoff("$space,$gallery,$signedBlank", savedGallery, "a", extra = completed)
      checkHandoff("$first,$image,$blank,$secondImage", "$withImage,${savedNote("message-1", secondImage)}", "a", "message-1", extra = completed)
      checkHandoff("$first,$image,$signedBlank,$first,$image", "$withImage,$withImage", "a", "a", extra = completed)
      checkHandoff("$gallery,$noteText", "$savedGallery,${displayedNote(noteText, completed)}", "a", null, extra = completed)
      val media = "$noteText,$image"
      val projected = savedNote("message-1", media)
      checkHandoff(media, projected, "message-1")
      val aborted = ",\"stopReason\":\"aborted\""
      val emptyAbort = displayedNote("", aborted)
      checkHandoff(media, "$projected,$emptyAbort", "message-1", null, extra = aborted)
      for (extra in listOf(",\"stopReason\":\"error\"", ",\"errorMessage\":\"\"")) {
        checkHandoff(media, displayedNote(media, extra), null, extra = extra)
      }
    }

  @Test
  fun imageOnlyEventKeepsItsGalleryWhenHistoryRestoresTheCaption() =
    runTest {
      val images = galleryImages.joinToString(",")
      val live = """{"role":"assistant","display":true,"stopReason":"stop","content":[$images],"__openclaw":{"id":"message-1"}}"""
      val caption = """{"type":"text","text":"Reading the index."}"""
      val note = savedNote("a", "$caption,$images")

      fun checkGallery(
        history: String,
        match: Int?,
        vararg items: String,
      ) {
        val replay = CompletableDeferred<String>()
        val (pending, controller) = resetLiveNote(live, history, replay)
        assertNull(pending.streamFallbackItemId)
        assertEquals((1..5).map { "/media/proof-$it.png" }, pending.content.map { it.url })
        val saved = controller.messages.value
        assertEquals(items.toList(), saved.map { it.streamFallbackItemId })
        assertEquals(items.size, saved.map { it.id }.distinct().size)
        if (match == null) {
          assertTrue(saved.none { it.id == pending.id })
          return
        }
        assertEquals(pending.id, saved[match].id)
        assertEquals("Reading the index.", saved[match].content.first().text)
        assertEquals(pending.content, saved[match].content.drop(1))
        controller.handleGatewayEvent("session.message", event(live))
        runCurrent()
        assertEquals(saved, controller.messages.value)
        replay.complete(delta(""))
        runCurrent()
        assertEquals(saved, controller.messages.value)
      }

      checkGallery(note, 0, "a")
      checkGallery("${savedNote("b")},$note", 1, "b", "a")
      checkGallery("$note,${savedNote("b", "$caption,$images")}", null, "a", "b")
      checkGallery(savedNote("a", "$caption,${galleryImages.reversed().joinToString(",")}"), null, "a")
    }

  @Test
  fun blankFinalMarkersLeaveTheGalleryWithItsSavedOwner() =
    runTest {
      val images = galleryImages.joinToString(",")
      val marker = """{"type":"text","text":"","textSignature":"{\"v\":1,\"id\":\"answer\",\"phase\":\"final_answer\"}"}"""
      val caption = """{"type":"text","text":"Reading the index."}"""
      val gallery = savedNote("a", "$caption,$images")

      fun displayed(blocks: String) = """{"role":"assistant","display":true,"stopReason":"stop","content":[$blocks],"__openclaw":{"id":"message-1"}}"""

      fun checkOwner(
        blocks: String,
        history: String,
        vararg items: String?,
      ) {
        val (live, controller) = resetLiveNote(displayed(blocks), history)
        assertEquals("final_answer", live.phase)
        assertNull(live.streamFallbackItemId)
        val saved = controller.messages.value
        assertEquals(items.toList(), saved.map { it.streamFallbackItemId })
        assertEquals(items.size, saved.map { it.id }.distinct().size)
        val owner = saved.single { row -> row.content.any { it.type == "image" } }
        assertEquals((1..5).map { "/media/proof-$it.png" }, owner.content.filter { it.type == "image" }.map { it.url })
        assertEquals(live.id, owner.id)
      }

      checkOwner("$images,$marker", gallery, "a")
      val leading = "$marker,$images"
      checkOwner(leading, gallery, "a")
      checkOwner(leading, "${savedNote("a", caption)},${displayed(leading)}", "a", null)
    }

  @Test
  fun refreshAndOverlappingHistoryKeepEachPartOfOneReply() =
    runTest {
      val first = savedNote("fragment-a")
      val second = savedNote("fragment-b")
      val answer =
        """{"role":"assistant","content":[{"type":"text","text":"Final answer","textSignature":"{\"v\":1,\"id\":\"final\",\"phase\":\"final_answer\"}"}],"__openclaw":{"id":"message-1"}}"""
      val reply = "$first,$second,$answer"
      var tail = page(reply, """, "deltaCursor":"d1"""")
      val controller =
        backgroundScope.createChatController { method, params ->
          if (method != "chat.history") return@createChatController emptyChatGatewayResponse(method)
          val request = chatControllerTestJson.parseToJsonElement(requireNotNull(params)).jsonObject
          when (request["cursor"]?.jsonPrimitive?.content) {
            null -> tail
            "d1" -> delta("")
            "d2", "d3" -> """{"kind":"reset"}"""
            "older" -> page(row("message-0", role = "user") + "," + reply)
            else -> error("unexpected cursor")
          }
        }
      controller.load(key)
      runCurrent()
      val initial = controller.messages.value
      assertEquals(listOf("commentary", "commentary", "final_answer"), initial.map { it.phase })
      assertTrue(initial.all { it.entryId == "message-1" && it.role == "assistant" })
      assertEquals(3, initial.map { it.id }.toSet().size)
      controller.refresh()
      runCurrent()
      assertEquals(initial, controller.messages.value)

      tail = page("$second,$answer", """, "deltaCursor":"d3"""")
      controller.refresh()
      runCurrent()
      assertEquals(initial.drop(1), controller.messages.value)
      tail = pageWithOlder("older", reply)
      controller.refresh()
      runCurrent()
      val restored = controller.messages.value
      assertEquals(3, restored.size)
      assertEquals(initial.drop(1), restored.drop(1))
      controller.loadHistoryPage(older = true)
      runCurrent()
      val paged = controller.messages.value
      assertEquals("message-0", paged.first().entryId)
      assertEquals(restored, paged.drop(1))
    }

  @Test
  fun deltaRunReconciliationPreservesConfirmedThinkingLevel() =
    runTest {
      for ((thinkingMetadata, reconciledLevel) in listOf("high" to "high", null to "high", "medium" to "medium")) {
        val thinkingField = thinkingMetadata?.let { ",\"thinkingLevel\":\"$it\"" }.orEmpty()
        val cursors = mutableListOf<String?>()
        val sentThinkingLevels = mutableListOf<String>()
        var sentMessage: JsonObject? = null
        val controller =
          backgroundScope.createChatController { method, params ->
            when (method) {
              "sessions.patch" -> {
                val patch = chatControllerTestJson.parseToJsonElement(requireNotNull(params)).jsonObject
                assertEquals("high", patch["thinkingLevel"]?.jsonPrimitive?.content)
                """{"resolved":{"thinkingLevel":"high"}}"""
              }

              "chat.send" -> {
                val message = chatControllerTestJson.parseToJsonElement(requireNotNull(params)).jsonObject
                sentMessage = message
                sentThinkingLevels += message.getValue("thinking").jsonPrimitive.content
                """{"runId":${message["idempotencyKey"]},"status":"ok"}"""
              }

              "chat.history" -> {
                val cursor =
                  chatControllerTestJson
                    .parseToJsonElement(requireNotNull(params))
                    .jsonObject["cursor"]
                    ?.jsonPrimitive
                    ?.content
                cursors += cursor
                if (cursor == null) {
                  page(row("initial"), """, "thinkingLevel":"off", "deltaCursor":"d1"""")
                } else {
                  val message = checkNotNull(sentMessage)
                  val id = message.getValue("idempotencyKey").jsonPrimitive.content
                  val entry = "turn-${sentThinkingLevels.size}"
                  val persisted = """{"role":"user","content":${message["message"]},"idempotencyKey":"$id:user","__openclaw":{"id":"$entry"}}"""
                  """{"kind":"delta","messages":[${event(persisted)}],"deltaCursor":"d${cursors.size}","sessionInfo":{"sessionId":"physical","activeLeafEntryId":"$entry"$thinkingField}}"""
                }
              }

              else -> {
                emptyChatGatewayResponse(method)
              }
            }
          }
        controller.load(key)
        runCurrent()
        assertEquals("off", controller.thinkingLevel.value)
        controller.setThinkingLevel("high")
        runCurrent()
        assertEquals("high", controller.thinkingLevel.value)
        assertTrue(controller.pendingSessionSettingsKeys.value.isEmpty())

        repeat(2) { turn ->
          assertTrue(controller.sendMessageAwaitAcceptance("turn $turn", controller.thinkingLevel.value, emptyList()))
          runCurrent()
          assertEquals("delta metadata: $thinkingMetadata", reconciledLevel, controller.thinkingLevel.value)
          assertEquals(
            reconciledLevel,
            controller.sessions.value
              .single { it.key == key }
              .thinkingLevel,
          )
        }
        assertEquals(listOf(null, "d1", "d2"), cursors)
        assertEquals(listOf("high", reconciledLevel), sentThinkingLevels)
      }
    }

  @Test
  fun olderHiddenPagesPrependWithoutLosingLiveTailAndRetryKeepsBoundary() =
    runTest {
      val requests = mutableListOf<String?>()
      var fail = true
      val controller =
        backgroundScope.createChatController { method, params ->
          if (method != "chat.history") {
            emptyChatGatewayResponse(method)
          } else {
            val cursor =
              chatControllerTestJson
                .parseToJsonElement(requireNotNull(params))
                .jsonObject["cursor"]
                ?.jsonPrimitive
                ?.content
            requests += cursor
            when (cursor) {
              null -> page(row("c"), """, "deltaCursor":"d1", "olderCursor":"o1"""")
              "o1" -> if (fail) error("offline") else page("", """, "olderCursor":"o2"""")
              "o2" -> page(listOf(row("a"), row("b"), row("c")).joinToString(","), """, "newerCursor":"reverse-page-only"""")
              "d1" -> delta(event(row("d")))
              "d2" -> delta(event(row("e")), "d3")
              else -> error("unexpected cursor $cursor")
            }
          }
        }
      controller.load(key)
      runCurrent()
      val anchor =
        controller.messages.value
          .single()
          .id
      controller.loadHistoryPage(older = true)
      runCurrent()
      assertTrue(controller.historyPaging.value.failed)
      assertFalse(controller.historyPaging.value.loading)
      assertFalse(controller.historyPaging.value.olderComplete)
      assertEquals(listOf("c"), controller.messages.value.map { it.entryId })
      fail = false
      controller.loadHistoryPage(older = true)
      runCurrent()
      assertTrue(controller.historyPaging.value.olderComplete)
      controller.invalidate()
      runCurrent()
      assertEquals(listOf("a", "b", "c", "d"), controller.messages.value.map { it.entryId })
      assertEquals(anchor, controller.messages.value[2].id)
      assertFalse(controller.historyPaging.value.hasOlder)
      assertFalse(controller.historyPaging.value.hasNewer)
      assertTrue(controller.historyPaging.value.olderComplete)
      controller.refresh()
      runCurrent()
      assertEquals(listOf("a", "b", "c", "d", "e"), controller.messages.value.map { it.entryId })
      assertEquals(anchor, controller.messages.value[2].id)
      assertTrue(controller.historyPaging.value.olderComplete)
      assertEquals(listOf(null, "o1", "o1", "o2", "d1", "d2"), requests)
    }

  @Test
  fun newerContinuationWalksEmptyPagesAndDeduplicatesOverlaps() =
    runTest {
      val controller =
        backgroundScope.createChatController { method, params ->
          if (method != "chat.history") {
            emptyChatGatewayResponse(method)
          } else {
            when (
              chatControllerTestJson
                .parseToJsonElement(requireNotNull(params))
                .jsonObject["cursor"]
                ?.jsonPrimitive
                ?.content
            ) {
              null -> page(row("a"), """, "newerCursor":"n1"""")
              "n1" -> page("", """, "newerCursor":"n2"""")
              "n2" -> page(listOf(row("a"), row("b")).joinToString(","), """, "deltaCursor":"d1"""")
              else -> error("unexpected request")
            }
          }
        }
      controller.load(key)
      runCurrent()
      assertEquals(listOf("a", "b"), controller.messages.value.map { it.entryId })
      assertFalse(controller.historyPaging.value.hasNewer)
      assertFalse(controller.historyPaging.value.loading)
      assertFalse(controller.historyPaging.value.olderComplete)
    }

  @Test
  fun deltaResetRestoresOnlyFreshRowsFromTheOverlappingTranscript() =
    runTest {
      var tail = page(row("tail"), """, "olderCursor":"old-page", "deltaCursor":"old-delta"""")
      val controller =
        openChatAndLoadOlder { cursor, _ ->
          when (cursor) {
            null -> tail
            "old-page" -> page(listOf(row("marker", "old text"), row("removed")).joinToString(","))
            "old-delta", "new-delta" -> """{"kind":"reset"}"""
            "new-page" -> page(row("marker", "updated text"))
            else -> error("Unexpected cursor $cursor")
          }
        }
      val marker = controller.messages.value.first()
      tail = page(row("tail"), """, "olderCursor":"new-page", "deltaCursor":"new-delta"""")
      controller.invalidate()
      runCurrent()
      val restored = controller.messages.value
      assertEquals(listOf("marker", "tail"), restored.map { it.entryId })
      val restoredMarker = restored.first()
      assertEquals(marker.id, restoredMarker.id)
      assertEquals("updated text", restoredMarker.content.single().text)
      assertTrue(controller.historyPaging.value.olderComplete)

      // A reset can contain the entire loaded range without fetching a page.
      val narrowTail = tail
      tail = page(listOf(row("marker"), row("tail")).joinToString(","), """, "hasMore":false, "deltaCursor":"new-delta"""")
      controller.invalidate()
      runCurrent()
      val coveredMarker = controller.messages.value.first()
      assertEquals("marker", coveredMarker.content.single().text)
      tail = narrowTail
      controller.invalidate()
      runCurrent()
      assertEquals(listOf("marker", "tail"), controller.messages.value.map { it.entryId })
      val reloadedMarker = controller.messages.value.first()
      assertEquals("updated text", reloadedMarker.content.single().text)

      tail = pageWithOlder("unseen", row("disjoint"))
      controller.invalidate()
      runCurrent()
      assertEquals(listOf("disjoint"), controller.messages.value.map { it.entryId })
      assertTrue(controller.historyPaging.value.hasOlder)
    }

  @Test
  fun refusedReadsOfOneRefreshShareFiveRetries() =
    runTest {
      var refusals = mutableMapOf<String?, Int>()
      val refused = mutableListOf<String?>()
      var tail = page(row("tail"), """, "olderCursor":"old-page", "deltaCursor":"old-delta"""")
      val controller =
        openChatAndLoadOlder { cursor, _ ->
          val left = refusals[cursor] ?: 0
          if (left > 0) {
            refusals[cursor] = left - 1
            refused += cursor
            throw GatewayRequestRejected(
              ErrorShape("UNAVAILABLE", "history refused", GatewayErrorDetails(null, false, null, retryable = true, retryAfterMs = 250), retryable = true),
            )
          }
          when (cursor) {
            null -> tail
            "old-page" -> page(row("marker"))
            "old-delta" -> """{"kind":"reset"}"""
            "new-page" -> page(row("marker"))
            else -> error("Unexpected cursor $cursor")
          }
        }
      assertEquals(listOf("marker", "tail"), controller.messages.value.map { it.entryId })
      tail = page(row("tail", "fresh"), """, "olderCursor":"new-page", "deltaCursor":"new-delta"""")
      refusals = mutableMapOf("old-delta" to 2, null to 2, "new-page" to 100)
      controller.refresh()
      advanceTimeBy(10_000)
      runCurrent()

      assertEquals(listOf("old-delta", "old-delta", null, null, "new-page", "new-page"), refused)
      val newest = controller.messages.value.last()
      assertEquals("fresh", newest.content.single().text)
      assertFalse(controller.historyLoading.value)
    }

  @Test
  fun deltaResetPublishesFetchedAudioWhenOlderRequestTimesOut() = checkResetBackfill(windowReset = false)

  @Test
  fun deltaResetReopensAudioWhenOlderWindowResets() = checkResetBackfill(windowReset = true)

  private fun checkResetBackfill(windowReset: Boolean) =
    runTest {
      fun audioTail(
        clip: String,
        fields: String = "",
      ): String {
        val id = if (clip == "fetched") "11111111-1111-4111-8111-111111111111" else "22222222-2222-4222-8222-222222222222"
        val audio = """{"type":"attachment","attachment":{"kind":"audio","label":"$clip.wav","mimeType":"audio/wav","url":"/api/chat/media/outgoing/main/$id/full"}}"""
        val reply = """{"role":"assistant","content":[{"type":"text","text":"Here is your clip"},$audio],"__openclaw":{"id":"reply"}}"""
        return page(reply, """, "deltaCursor":"$clip-delta"$fields""")
      }

      val reopened = CompletableDeferred<String>()
      var tail = CompletableDeferred(page(row("reply", "Here is your clip"), """, "olderCursor":"original-page", "deltaCursor":"original-delta""""))
      val cursors = mutableListOf<String?>()
      val controller =
        openChatAndLoadOlder { cursor, _ ->
          cursors += cursor
          if (cursor == "backfill") {
            if (!windowReset) throw GatewayRequestOutcomeUnknown("request timeout")
            tail = reopened
            return@openChatAndLoadOlder """{"windowReset":true}"""
          }
          when (cursor) {
            null -> tail.await()
            "original-page" -> page(row("marker"))
            "original-delta" -> """{"kind":"reset"}"""
            "fetched-delta", "reopened-delta" -> delta(event(row("live")))
            else -> error("Unexpected cursor $cursor")
          }
        }
      tail = CompletableDeferred(audioTail("fetched", """, "olderCursor":"backfill""""))
      controller.invalidate()
      runCurrent()
      if (windowReset) {
        val waiting = controller.messages.value
        assertEquals(listOf("marker", "reply"), waiting.map { it.entryId })
        assertTrue(waiting.last().content.none { it.type == "audio" })
        reopened.complete(audioTail("reopened"))
        runCurrent()
      }
      val clip = if (windowReset) "reopened" else "fetched"
      val recovered = controller.messages.value
      val beforeNextRead = cursors.size
      controller.invalidate()
      runCurrent()
      val nextReads = cursors.drop(beforeNextRead)
      val attachments = recovered.single { it.entryId == "reply" }.content.filter { it.type == "audio" }
      assertEquals("History requests: $cursors", listOf("$clip.wav"), attachments.map { it.fileName })
      assertTrue("Backfill did not run: $cursors", "backfill" in cursors)
      assertEquals(listOf("$clip-delta"), nextReads)
      assertEquals(listOf("reply", "live"), controller.messages.value.map { it.entryId })
    }

  @Test
  fun replacementWindowPublishesNextAudioWithoutReloadingOlderPages() = checkNextAudioAfterRangeDropped("note-240", "backfill", null) { """{"windowReset":true}""" }

  @Test
  fun timedOutBackfillPublishesNextAudioWithoutReloadingOlderPages() = checkNextAudioAfterRangeDropped("note-240", "backfill") { throw GatewayRequestOutcomeUnknown("request timeout") }

  @Test
  fun disjointTailPublishesNextAudioWithoutReloadingOlderPages() = checkNextAudioAfterRangeDropped("old-tail") { error("A disjoint tail must not backfill") }

  @Test
  fun trimmedCompleteTailPublishesNextAudioWithoutReloadingOlderPages() = checkNextAudioAfterRangeDropped("note-240", completeTail = true) { error("A complete tail must not backfill") }

  private fun checkNextAudioAfterRangeDropped(
    initialTailId: String,
    vararg firstBackfillReads: String?,
    completeTail: Boolean = false,
    backfill: () -> String,
  ) = runTest {
    val note240 = positioned("note-240", 240)
    val note241 = row("note-241")
    val audio = """{"type":"attachment","attachment":{"kind":"audio","label":"reply.wav","mimeType":"audio/wav"}}"""
    val spoken241 = """{"role":"assistant","content":[{"type":"text","text":"note-241"},$audio],"__openclaw":{"id":"note-241"}}"""
    var tail = page(positioned(initialTailId, 240), """, "olderCursor":"older", "deltaCursor":"original-delta"""")
    val held = CompletableDeferred<String>()
    val reads = mutableListOf<String?>()
    val controller =
      openChatAndLoadOlder { cursor, _ ->
        reads += cursor
        when (cursor) {
          null -> tail
          "older" -> page(positioned("marker", 1))
          "original-delta", "replacement-delta" -> """{"kind":"reset"}"""
          "backfill" -> backfill()
          "unneeded-page" -> held.await()
          else -> error("Unexpected cursor $cursor")
        }
      }
    assertEquals(listOf("marker", initialTailId), controller.messages.value.map { it.entryId })
    reads.clear()
    val boundary = if (completeTail) """, "hasMore":false""" else """, "olderCursor":"backfill""""
    tail = page(listOf(positioned("note-239", 239), note240, note241).joinToString(","), """, "deltaCursor":"replacement-delta"$boundary""")
    controller.invalidate()
    runCurrent()
    assertEquals(listOf("original-delta", null) + firstBackfillReads, reads)
    assertEquals(listOf("note-239", "note-240", "note-241"), controller.messages.value.map { it.entryId })
    reads.clear()
    tail = pageWithOlder("unneeded-page", note240, spoken241)
    controller.invalidate()
    runCurrent()
    val reply = controller.messages.value.single { it.entryId == "note-241" }
    assertEquals("Second update: $reads", listOf("reply.wav"), reply.content.filter { it.type == "audio" }.map { it.fileName })
    assertEquals(listOf("replacement-delta", null), reads)
  }

  @Test
  fun resetMalformedAndWindowResetReopenWithoutPublishingPartialRows() =
    runTest {
      for (invalid in listOf(
        """{"kind":"reset"}""",
        delta(event(row("partial")) + ",{}", "bad"),
        delta("", "bad").replace("[]", "{}"),
        """{"messages":[],"windowReset":true}""",
      )) {
        var reads = 0
        val cursors = mutableListOf<String?>()
        val controller =
          backgroundScope.createChatController { method, params ->
            if (method != "chat.history") {
              emptyChatGatewayResponse(method)
            } else {
              cursors +=
                chatControllerTestJson
                  .parseToJsonElement(requireNotNull(params))
                  .jsonObject["cursor"]
                  ?.jsonPrimitive
                  ?.content
              when (reads++) {
                0 -> page(row("old"), """, "deltaCursor":"d1"""")
                1 -> invalid
                else -> page(row("replacement"), """, "deltaCursor":"fresh"""")
              }
            }
          }
        controller.load(key)
        runCurrent()
        controller.invalidate()
        runCurrent()
        assertEquals(listOf("replacement"), controller.messages.value.map { it.entryId })
        assertEquals(listOf(null, "d1", null), cursors)
      }
    }

  @Test
  fun stalePageCannotCrossSessionResetReconnectOrBranchSelection() =
    runTest {
      val hello =
        GatewayHelloSummary(
          serverName = null,
          remoteAddress = null,
          serverVersion = "1",
          mainSessionKey = null,
          updateAvailable = null,
          authRole = "operator",
          authScopes = listOf("operator.admin"),
          authRoleAllowsAdmin = true,
          bootId = "boot",
          recoveryScope = "operator",
          appliedConfigHash = "config",
        )
      for (change in listOf("load", "session", "reset", "reconnect", "branch", "agent", "gateway", "resume", "config", "denied", "unconfirmed", "noDefault", "boot", "operator", "scopes", "legacy")) {
        var gateway = ChatCacheScope("gateway-test", 1L)
        var agent = "main"
        val delayed = CompletableDeferred<String>()
        val resume = CompletableDeferred<String>()
        var resumedReads = 0
        var sentThinking: String? = null
        var tails = 0
        val controller =
          backgroundScope.createChatController(cacheScope = { gateway }, currentDefaultAgentId = { agent }) { method, params ->
            if (method == "chat.send") {
              val payload = chatControllerTestJson.parseToJsonElement(requireNotNull(params)).jsonObject
              sentThinking = payload.getValue("thinking").jsonPrimitive.content
              """{"runId":${payload["idempotencyKey"]},"status":"ok"}"""
            } else if (method != "chat.history") {
              emptyChatGatewayResponse(method)
            } else {
              val request = chatControllerTestJson.parseToJsonElement(requireNotNull(params)).jsonObject
              if (request["cursor"] == JsonPrimitive("o1")) {
                delayed.await()
              } else if (request["cursor"] == JsonPrimitive("d1")) {
                resumedReads++
                when (change) {
                  "denied" -> throw GatewayRequestRejected(ErrorShape("INVALID_REQUEST", "access denied"))
                  "unconfirmed" -> """{"kind":"delta","messages":[],"deltaCursor":"d2"}"""
                  "noDefault" -> delta("")
                  else -> resume.await()
                }
              } else {
                tails++
                val level = if (tails == 1) "high" else "medium"
                page(row(if (tails == 1) "old" else "current"), """, "thinkingLevel":"$level", "sessionInfo":{"sessionId":"physical"}, "olderCursor":"o1", "deltaCursor":"d1"""")
              }
            }
          }
        controller.onOperatorHello(hello)
        val selected = if (change == "agent") "global" else key
        controller.load(selected)
        runCurrent()
        controller.loadHistoryPage(older = true)
        runCurrent()
        assertTrue(controller.historyPaging.value.loading)
        when (change) {
          "load" -> {
            controller.load("agent:main:other")
          }

          "session" -> {
            controller.switchSession("agent:main:other")
          }

          "reset" -> {
            controller.handleGatewayEvent("sessions.changed", """{"sessionKey":"$key","agentId":"main","reason":"reset"}""")
          }

          "branch" -> {
            controller.handleGatewayEvent("sessions.changed", """{"sessionKey":"$key","agentId":"main","reason":"branch-switch"}""")
          }

          "agent" -> {
            agent = "other"
            controller.onDefaultAgentChanged(agent)
          }

          "gateway" -> {
            controller.onGatewayScopeChanging()
            gateway = ChatCacheScope("gateway-other", 1L)
            controller.load(key)
          }

          else -> {
            if (change == "resume") assertEquals("high", controller.thinkingLevel.value)
            controller.onDisconnected("test")
            controller.onDisconnected("Reconnecting…")
            if (change == "reconnect") gateway = gateway.copy(connectionGeneration = 2)
            controller.onOperatorHello(
              when (change) {
                "config" -> hello.copy(appliedConfigHash = "changed")
                "boot" -> hello.copy(bootId = "restarted")
                "operator" -> hello.copy(recoveryScope = "other")
                "scopes" -> hello.copy(authScopes = listOf("operator.read"))
                "legacy" -> hello.copy(recoveryScope = null)
                else -> hello
              },
            )
            if (change == "resume") {
              controller.handleGatewayEvent("tick", null)
              runCurrent()
            }
            controller.onGatewayConnected()
            runCurrent()
            if (change == "denied") {
              assertEquals(ChatHistoryAccess.Refused, controller.historyAccess.value)
              controller.onGatewayConnected()
              runCurrent()
            }
            if (change == "resume") {
              controller.handleGatewayEvent("tick", null)
              controller.handleGatewayEvent("health", null)
              runCurrent()
            }
            resume.complete(
              """{"kind":"delta","messages":[${event(row("current"))}],"deltaCursor":"d2","sessionInfo":{"sessionId":"physical","thinkingDefault":"medium"}}""",
            )
          }
        }
        runCurrent()
        delayed.complete(page(row("stale")))
        runCurrent()
        if (change in listOf("resume", "denied", "unconfirmed", "noDefault")) assertEquals(change, 1, resumedReads)
        val expected = if (change == "resume") listOf("old", "current") else listOf("current")
        assertEquals(change, expected, controller.messages.value.map { it.entryId })
        assertFalse(change, controller.historyPaging.value.loading)
        if (change == "resume" || change == "noDefault") {
          assertEquals("medium", controller.thinkingLevel.value)
          assertTrue(controller.sendMessageAwaitAcceptance("next", controller.thinkingLevel.value, emptyList()))
          runCurrent()
          assertEquals("medium", sentThinking)
        }
      }
    }

  @Test
  fun staleDeltaCannotReplaceNewerRefreshAndLiveRowCannotSkipPredecessor() =
    runTest {
      val delayed = CompletableDeferred<String>()
      var deltaReads = 0
      val controller =
        backgroundScope.createChatController { method, params ->
          if (method != "chat.history") {
            emptyChatGatewayResponse(method)
          } else {
            val cursor =
              chatControllerTestJson
                .parseToJsonElement(requireNotNull(params))
                .jsonObject["cursor"]
                ?.jsonPrimitive
                ?.content
            if (cursor == null) {
              page(row("a"), """, "deltaCursor":"d1"""")
            } else {
              if (deltaReads++ == 0) delayed.await() else delta(listOf(event(row("b")), event(row("c"))).joinToString(","), "d3")
            }
          }
        }
      controller.load(key)
      runCurrent()
      controller.handleGatewayEvent("session.message", event(row("c")))
      runCurrent()
      assertEquals(listOf("a", "c"), controller.messages.value.map { it.entryId })
      controller.refresh()
      runCurrent()
      assertEquals(listOf("a", "b", "c"), controller.messages.value.map { it.entryId })
      delayed.complete(delta(event(row("stale")), "old"))
      runCurrent()
      assertEquals(listOf("a", "b", "c"), controller.messages.value.map { it.entryId })
    }

  @Test
  fun concurrentDeltasUseAcceptedCursorAndLiveReplayUpdatesOneCanonicalRow() =
    runTest {
      val delayed = CompletableDeferred<String>()
      val cursors = mutableListOf<String?>()
      val controller =
        backgroundScope.createChatController { method, params ->
          if (method != "chat.history") {
            emptyChatGatewayResponse(method)
          } else {
            val cursor =
              chatControllerTestJson
                .parseToJsonElement(requireNotNull(params))
                .jsonObject["cursor"]
                ?.jsonPrimitive
                ?.content
            cursors += cursor
            when (cursor) {
              null -> page(row("a"), """, "deltaCursor":"d1"""")
              "d1" -> delayed.await()
              "d2" -> delta(event(row("b", "final")), "d3")
              else -> delta("", "d4")
            }
          }
        }
      controller.load(key)
      runCurrent()
      controller.invalidate()
      runCurrent()
      controller.handleGatewayEvent("session.message", event(row("b", "live")))
      runCurrent()
      assertEquals(listOf(null, "d1"), cursors)
      delayed.complete(delta(event(row("b", "first"))))
      runCurrent()
      assertEquals(listOf("a", "b"), controller.messages.value.map { it.entryId })
      assertEquals(
        "final",
        controller.messages.value
          .last()
          .content
          .single()
          .text,
      )
      assertEquals(listOf(null, "d1", "d2"), cursors)
    }
}
