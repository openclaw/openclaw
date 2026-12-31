package ai.openclaw.app.chat

import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayErrorDetails
import ai.openclaw.app.gateway.GatewayRequestOutcomeUnknown
import ai.openclaw.app.gateway.GatewayRequestRejected
import ai.openclaw.app.ui.chat.ChatTimelineItem
import ai.openclaw.app.ui.chat.EmptyChatState
import ai.openclaw.app.ui.chat.buildTimeline
import ai.openclaw.app.ui.chat.emptyChatState
import ai.openclaw.app.ui.chat.prepareChatHistory
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

/**
 * Deterministic streaming replay scenarios: a ScriptedGateway replays scripted
 * chat.event/chat.history sequences into ChatController under virtual time.
 */
@RunWith(RobolectricTestRunner::class)
class ChatControllerStreamReplayTest {
  private val json = Json { ignoreUnknownKeys = true }

  private fun TestScope.newController(gateway: ScriptedGateway): ChatController = ChatController(scope = this, commandOutbox = this.createChatCommandOutbox(), cacheScope = { ChatCacheScope("gateway-test", 1L) }, json = json, requestGateway = gateway::request, gatewayAdvertisesCapability = { it == "session-scoped-model-catalog" })

  @OptIn(ExperimentalCoroutinesApi::class)
  private fun TestScope.loadController(gateway: ScriptedGateway): ChatController {
    gateway.respondWith("chat.history", historyResponse("session-1", emptyList()))
    return newController(gateway).also {
      it.load("main")
      runCurrent()
    }
  }

  private fun transcript(controller: ChatController): List<Pair<String, String?>> =
    controller.messages.value.map { message ->
      val text =
        message.content
          .firstOrNull { it.type == "text" }
          ?.text
      message.role to text
    }

  private fun sessionMessagePayload(
    sessionKey: String,
    agentId: String = "main",
  ): String = """{"sessionKey":"$sessionKey","agentId":"$agentId","messageId":"voice-4","messageSeq":4,"message":{"role":"assistant","content":[{"type":"text","text":"second answer"}],"__openclaw":{"id":"voice-4","seq":4}},"session":{"key":"$sessionKey","sessionId":"session-voice","agentId":"$agentId"}}"""

  private fun sendAck(
    runId: String,
    status: String,
  ): String =
    buildJsonObject {
      put("runId", JsonPrimitive(runId))
      put("status", JsonPrimitive(status))
    }.toString()

  private inner class PendingRunReplay(
    val controller: ChatController,
    val gateway: ScriptedGateway,
    val owner: ChatComposerOwner,
  ) {
    suspend fun send(id: String): Boolean = controller.sendMessageAwaitAcceptance(id, "off", emptyList(), owner, idempotencyKey = id)

    val live get() = checkNotNull(controller.streamingAssistant.value)
    val noteId get() =
      live.visibleNotes
        .single()
        .message.id
    val savedId get() =
      controller.messages.value
        .first { it.role == "assistant" }
        .id
    val pendingNotes get() =
      controller.refreshingReplies.value
        .single()
        .notes

    fun visibleRows(): List<ChatMessage> {
      val notes = visibleNarration(controller.streamingAssistant.value, controller.refreshingReplies.value, owner)
      return withStreamingNotes(controller.messages.value, notes)
    }

    fun emit(
      id: String,
      text: String,
      replace: Boolean = false,
    ) = controller.handleGatewayEvent(
      "agent",
      """{"sessionKey":"${owner.sessionKey}","runId":"$id","stream":"assistant","data":{"itemId":"cli-assistant:$id","replace":$replace,"text":${JsonPrimitive(text)}}}""",
    )

    fun text(id: String) {
      controller.handleGatewayEvent("chat", chatDeltaPayload(owner.sessionKey, id, 1, null, "Original output"))
    }

    fun tool(
      id: String,
      callId: String,
      phase: String = "start",
    ) {
      controller.handleGatewayEvent(
        "agent",
        buildJsonObject {
          put("sessionKey", JsonPrimitive(owner.sessionKey))
          put("runId", JsonPrimitive(id))
          put("ts", JsonPrimitive(10))
          put("stream", JsonPrimitive("tool"))
          put(
            "data",
            buildJsonObject {
              put("phase", JsonPrimitive(phase))
              put("name", JsonPrimitive("edit"))
              put("toolCallId", JsonPrimitive(callId))
              put("args", buildJsonObject { put("path", JsonPrimitive("file.txt")) })
              put(
                "diff",
                buildJsonObject {
                  put("added", JsonPrimitive(2))
                  put("removed", JsonPrimitive(1))
                },
              )
            },
          )
        }.toString(),
      )
    }

    fun terminal(
      id: String,
      kind: String,
      otherRun: String? = null,
    ) {
      if (kind.startsWith("chat-")) {
        controller.handleGatewayEvent("chat", chatTerminalPayload(owner.sessionKey, id, 2, state = kind.removePrefix("chat-")))
        return
      }
      val event = if (kind.startsWith("session-")) "sessions.changed" else "agent"
      controller.handleGatewayEvent(
        event,
        buildJsonObject {
          put("sessionKey", JsonPrimitive(owner.sessionKey))
          put("agentId", JsonPrimitive(owner.agentId))
          put("runId", JsonPrimitive(id))
          put("seq", JsonPrimitive(2))
          if (event == "sessions.changed") {
            put("phase", JsonPrimitive(kind.removePrefix("session-")))
            put(
              "session",
              buildJsonObject {
                put("key", JsonPrimitive(owner.sessionKey))
                put("agentId", JsonPrimitive(owner.agentId))
                put("hasActiveRun", JsonPrimitive(otherRun != null))
                put("activeRunIds", JsonArray(listOfNotNull(otherRun?.let { JsonPrimitive(it) })))
              },
            )
          } else {
            put("stream", JsonPrimitive(if (kind == "stream-error") "error" else "lifecycle"))
            put("data", buildJsonObject { put("phase", JsonPrimitive(kind.removePrefix("lifecycle-"))) })
          }
        }.toString(),
      )
    }
  }

  @OptIn(ExperimentalCoroutinesApi::class)
  private suspend fun TestScope.withPendingRunReplay(
    provider: String? = null,
    runtime: String? = null,
    cacheScope: () -> ChatCacheScope? = { ChatCacheScope("gateway-test", 1L) },
    block: suspend PendingRunReplay.() -> Unit,
  ) {
    val gateway = ScriptedGateway(json)
    val initial = historyResponse("session-concurrent", emptyList())
    gateway.respondWith("chat.history", if (provider == null) initial else """{"sessionId":"session-concurrent","defaults":{"modelProvider":"$provider","model":"test","agentRuntime":{"id":${JsonPrimitive(runtime)}}},"messages":[]}""")
    gateway.respondWith("chat.abort", "{}")
    gateway.respondChatSend("started")
    val controller =
      backgroundScope.createChatController(
        cacheScope = cacheScope,
        gatewayAdvertisesMethod = { if (it == "chat.message.get") true else null },
        requestGateway = gateway::request,
      )
    val owner = ChatComposerOwner("gateway-test", "main", "agent:main:node-test")
    controller.prepareMainSessionKey(owner.sessionKey)
    controller.load(owner.sessionKey)
    runCurrent()
    // Recovery must not restore a wiped stream before the assertion observes it.
    val historyGate = CompletableDeferred<Unit>()
    gateway.respond("chat.history") {
      historyGate.await()
      historyResponse("session-concurrent", emptyList())
    }
    try {
      PendingRunReplay(controller, gateway, owner).block()
    } finally {
      controller.onDisconnected("test cleanup")
      historyGate.cancel()
    }
  }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun textBeforeAToolStaysAboveAMessageSentLater() =
    runTest {
      withPendingRunReplay("anthropic", "claude-cli") {
        fun assistant(
          text: String,
          replace: Boolean = false,
        ) = emit("first", "[[reply_to_current]] $text", replace)

        fun visible(includeTools: Boolean = false): List<String> {
          val live = controller.streamingAssistant.value
          return prepareChatHistory(visibleRows(), owner.sessionKey, owner.sessionKey)
            .buildTimeline(controller.pendingRunCount.value, controller.toolActivities.value, live?.text)
            .items
            .asReversed()
            .mapNotNull {
              when (it) {
                is ChatTimelineItem.Message -> {
                  it.message.content.firstNotNullOfOrNull { block -> block.text }
                }

                is ChatTimelineItem.StreamingAssistant -> {
                  it.text
                }

                is ChatTimelineItem.ToolActivity -> {
                  if (includeTools) {
                    it.tools
                      .first()
                      .activity.toolCallId
                  } else {
                    null
                  }
                }

                else -> {
                  null
                }
              }
            }
        }

        assertTrue(send("first"))
        val full = "Starting." + "x".repeat(8991)
        assistant("[[tts:text]]Spoken only.[[/tts:text]]Starting")
        assertEquals(listOf("first"), visible())
        controller.handleGatewayEvent("chat", chatDeltaPayload(owner.sessionKey, "first", 1, null, "Starting"))
        tool("first", "edit-1", "input_delta")
        assistant("[[tts:text]]Spoken only.[[/tts:text]]$full")
        controller.handleGatewayEvent(
          "agent",
          """{"sessionKey":"${owner.sessionKey}","runId":"first","stream":"item","data":{"itemId":"edit-1","kind":"tool","title":"Edit","phase":"start","toolCallId":"edit-1"}}""",
        )
        assertEquals(listOf("first", "Starting"), visible())
        assertTrue(
          live.notes
            .isEmpty(),
        )
        controller.handleGatewayEvent("chat", chatDeltaPayload(owner.sessionKey, "first", 2, null, " $full"))
        controller.handleGatewayEvent(
          "session.tool",
          """{"sessionKey":"${owner.sessionKey}","runId":"first","stream":"tool","data":{"phase":"start","name":"edit","toolCallId":"edit-1"}}""",
        )
        assertTrue(send("followup"))
        text("followup")
        assertEquals(listOf("first", full, "followup", "Original output"), visible())
        controller.handleGatewayEvent("chat", chatDeltaPayload(owner.sessionKey, "first", 3, null, " $full"))
        assistant("$full\n\nHalfway.")
        assertEquals(listOf("first", full, "followup", "Halfway."), visible())

        val preview = full.take(8000) + CHAT_HISTORY_TRUNCATION_SUFFIX

        fun refresh(
          saved: String,
          tail: String,
          source: Int? = 2,
        ) {
          gateway.respondWith(
            "chat.history",
            """{"sessionId":"session-concurrent","olderCursor":"older","inFlightRun":{"runId":"first","textFromMessage":$source,"text":${JsonPrimitive(tail)}},"sessionInfo":{"hasActiveRun":true,"activeRunIds":["first","followup"]},"messages":[
              {"role":"user","content":"first","idempotencyKey":"first:user","timestamp":1000},
              {"role":"user","content":"followup","idempotencyKey":"followup:user","timestamp":1002},
              {"role":"assistant","runId":"first","timestamp":1003,"__openclaw":{"truncated":${saved == preview}},"content":[
                {"type":"text","text":${JsonPrimitive(saved)}},{"type":"toolCall","id":"edit-1","name":"edit","arguments":{}}
              ]}
            ]}""",
          )
          controller.refresh()
          runCurrent()
        }

        val originalId = noteId

        fun reconnect(
          id: String,
          text: String,
          early: String? = null,
        ) {
          controller.onDisconnected("link lost")
          val sealed = listOf("first", full, "followup")
          assertEquals(sealed, visible())
          assertTrue(controller.pendingToolCalls.value.isEmpty())
          val gate = CompletableDeferred<Unit>()
          gateway.respond("chat.history") {
            gate.await()
            """{"sessionId":"session-concurrent","defaults":{"modelProvider":"anthropic","model":"test","agentRuntime":{"id":"claude-cli"}},"inFlightRun":{"runId":"$id","text":${JsonPrimitive(text)}},"sessionInfo":{"hasActiveRun":true,"activeRunIds":["first","followup"]},"messages":[
              {"role":"user","content":"first","idempotencyKey":"first:user","timestamp":1000},
              {"role":"user","content":"followup","idempotencyKey":"followup:user","timestamp":1002}
            ]}"""
          }
          controller.onGatewayConnected()
          runCurrent()
          assertEquals(sealed, visible())
          assertEquals(originalId, noteId)
          if (early != null) assistant(early)
          gate.complete(Unit)
          runCurrent()
        }
        reconnect("followup", "Other run.", "$full\n\nUpdated.")
        assertEquals(originalId, noteId)
        reconnect("first", "$full\n\nUp", "$full\n\nUpdated.")
        assertEquals(listOf("first", full, "followup", "Updated."), visible())
        assertEquals(originalId, noteId)
        reconnect("followup", "Other run.")
        assertEquals(listOf("first", full, "followup", "Other run."), visible())
        assistant("$full\n\nHalfway.")
        assertEquals(listOf("first", full, "followup", "Halfway."), visible())
        reconnect("first", "$full\n\nHalfway.")
        assertEquals(listOf("first", full, "followup", "Halfway."), visible())
        assertEquals(originalId, noteId)
        refresh(full, "$full\n\nHalfway.", source = null)
        assertEquals(listOf("first", full, "followup", "Halfway."), visible())
        assertEquals(listOf("first", full, "followup", "edit-1", "Halfway."), visible(includeTools = true))
        refresh(preview, "\n\nHalfway.")
        assertEquals(originalId, savedId)
        val expected = listOf("first", preview, "followup", "Halfway.")
        assertEquals(expected, visible())
        assistant("$full\n\nHalfway. More.")
        assertEquals(expected.dropLast(1) + "Halfway. More.", visible())
        assistant("[[tts:text]]Spoken only.[[/tts:text]]$full", replace = true)
        val replaced = chatDeltaPayload(owner.sessionKey, "first", 4, null, full).dropLast(1) + ""","replace":true}"""
        controller.handleGatewayEvent("chat", replaced)
        assertEquals(expected.dropLast(1), visible())
        assistant("$full\n\nHalfway.")
        tool("first", "edit-2")
        assistant("$full\n\nHalfway.\n\n$full")
        assertEquals(expected + full, visible())
        refresh(full, "\n\nHalfway. Finishing.")
        assertEquals(listOf("first", full, "followup", "Halfway.", "Finishing."), visible())
        gateway.respondWith("chat.history", """{"sessionId":"session-concurrent","messages":[{"role":"user","content":"older","timestamp":1}]}""")
        controller.loadHistoryPage(older = true)
        runCurrent()
        assertEquals(
          "older",
          controller.messages.value
            .first()
            .content
            .first()
            .text,
        )
        assertEquals(originalId, savedId)
        gateway.respond("chat.history") { kotlinx.coroutines.awaitCancellation() }
        terminal("first", "chat-final")
        runCurrent()
        assertEquals(originalId, savedId)
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun completionKeepsEarlierTextAboveTheFollowupAndEditBelowIt() =
    runTest {
      for (end in listOf("offline", "chat-aborted", "lifecycle-end", "session-end", "session-error", "stream-error")) {
        withPendingRunReplay("claude-cli") {
          assertTrue(send("a"))
          emit("a", "Starting.")
          tool("a", "one")
          assertTrue(send("b"))
          text("b")
          val users = """{"role":"user","content":"a","idempotencyKey":"a:user"},{"role":"user","content":"b","idempotencyKey":"b:user"}"""
          val saved = """,{"role":"assistant","runId":"a","content":[{"type":"text","text":"Starting."},{"type":"toolCall","id":"one","name":"edit","arguments":{}}]}"""
          val history = CompletableDeferred<Unit>()
          var available = end == "lifecycle-end"
          gateway.respond("chat.history") {
            history.await()
            """{"sessionId":"session-concurrent","inFlightRun":{"runId":"b","text":"Original output"},"messages":[$users${if (available) saved else ""}]}"""
          }
          val id = noteId

          fun checkPending() {
            val rows = visibleRows()
            assertEquals(end, listOf("a", "Starting.", "b"), rows.map { it.content.first().text })
            assertEquals(end, id, rows[1].id)
            assertEquals(end, "Original output", live.text)
          }
          if (end == "offline") {
            controller.onDisconnected("offline")
            controller.onGatewayConnected()
          } else {
            terminal("a", end, otherRun = "b")
            runCurrent()
            checkPending()
            if (end.startsWith("session-")) {
              val state = if (end == "session-end") "final" else "error"
              controller.handleGatewayEvent("chat", chatTerminalPayload(owner.sessionKey, "a", 3, state, assistantText = "Done.".takeIf { state == "final" }))
              runCurrent()
              checkPending()
              assertEquals(id, pendingNotes.single().message.id)
            }
          }
          history.complete(Unit)
          runCurrent()
          if (!available) {
            checkPending()
            assertEquals(id, pendingNotes.single().message.id)
            available = true
            controller.refresh()
            runCurrent()
          }
          assertTrue(controller.refreshingReplies.value.isEmpty())
          assertEquals("Original output", live.text)
          val rows = visibleRows()
          assertEquals(id, rows[1].id)
          assertEquals(listOf("a", "Starting.", "b", "one"), rows.map { it.content.first().let { part -> part.text ?: part.toolActivity?.toolCallId } })
        }
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun oneFinalRowKeepsTheEarlierTextAboveTheFollowupAndOnlyTheAnswerBelowIt() =
    runTest {
      for (identity in listOf("key", "run", "repeated", "exact")) {
        withPendingRunReplay("claude-cli") {
          assertTrue(send("a"))
          emit("a", "Starting.")
          tool("a", "one")
          assertTrue(send("b"))
          val repeated = identity == "repeated"
          val start = if (repeated) "Starting.\n\nStarting." else "Starting."
          if (repeated) {
            emit("a", start)
            tool("a", "two")
          }
          val before = visibleRows()
          val answer = if (identity == "exact") start else "$start\n\nDone."
          emit("a", answer)
          val finalRow =
            buildJsonObject {
              put("role", JsonPrimitive("assistant"))
              put("content", JsonPrimitive(answer))
              if (identity == "run") {
                put("runId", JsonPrimitive("a"))
                put("phase", JsonPrimitive("final_answer"))
              } else {
                put("idempotencyKey", JsonPrimitive("cli-assistant:a"))
                put("__openclaw", buildJsonObject { put("id", JsonPrimitive("final")) })
              }
            }
          gateway.respondWith(
            "chat.history",
            """{"sessionId":"session-concurrent","messages":[
              {"role":"user","content":"a","idempotencyKey":"a:user"},
              {"role":"user","content":"b","idempotencyKey":"b:user"},
              $finalRow
            ]}""",
          )
          controller.handleGatewayEvent("chat", chatTerminalPayload(owner.sessionKey, "a", 3, assistantText = answer))
          runCurrent()

          fun checkAnswer() {
            val saved = controller.messages.value.single { it.role == "assistant" }
            assertEquals(answer, saved.content.single().text)
            val rows = visibleRows()
            val expected = before.map { it.content.single().text } + listOfNotNull("Done.".takeUnless { identity == "exact" })
            assertEquals(identity, expected, rows.map { it.content.single().text })
            assertEquals(before.map { it.id }, rows.take(before.size).map { it.id })
            if (identity != "run") assertEquals("final", rows.last { it.role == "assistant" }.entryId)
            assertTrue(controller.refreshingReplies.value.isEmpty())
          }
          checkAnswer()
          advanceTimeBy(120_001)
          controller.refresh()
          runCurrent()
          checkAnswer()
        }
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun viewAllShowsOnlyTheAnswerWhenHistoryCutsOffInsideThePreToolText() =
    runTest {
      for (keyed in listOf(true, false)) {
        withPendingRunReplay("claude-cli") {
          val start = "Starting.".padEnd(9_000, 'x')
          val clipped = start.take(8_000) + CHAT_HISTORY_TRUNCATION_SUFFIX
          val answer = "$start\n\nDone."
          assertTrue(send("a"))
          emit("a", start)
          tool("a", "one")
          val note = noteId
          assertTrue(send("b"))
          emit("a", answer)

          fun row(text: String) =
            buildJsonObject {
              put("role", JsonPrimitive("assistant"))
              put("content", JsonPrimitive(text))
              if (keyed) put("idempotencyKey", JsonPrimitive("cli-assistant:a")) else put("runId", JsonPrimitive("a"))
              put("phase", JsonPrimitive("final_answer"))
              put(
                "__openclaw",
                buildJsonObject {
                  put("id", JsonPrimitive("final"))
                  put("truncated", JsonPrimitive(text == clipped))
                },
              )
            }
          val cappedHistory = CompletableDeferred<String>()
          val initialReads = gateway.callCount("chat.history")
          gateway.respond("chat.history") { cappedHistory.await() }
          controller.handleGatewayEvent("chat", chatTerminalPayload(owner.sessionKey, "a", 3, assistantText = answer))
          controller.handleGatewayEvent("chat", chatTerminalPayload(owner.sessionKey, "b", 1))
          runCurrent()
          assertEquals(2, gateway.callCount("chat.history") - initialReads)
          cappedHistory.complete(
            """{"sessionId":"session-concurrent","messages":[
              {"role":"user","content":"a","idempotencyKey":"a:user","__openclaw":{"id":"user-a"}},
              {"role":"user","content":"b","idempotencyKey":"b:user","__openclaw":{"id":"user-b"}},
              ${row(clipped)}
            ]}""",
          )
          runCurrent()

          fun checkPreview(): ChatMessage {
            val rows = visibleRows()
            val texts = rows.map { it.content.single().text }
            assertEquals(1, texts.count { it?.startsWith("Starting.") == true })
            assertEquals(listOf("a", start, "b", CHAT_HISTORY_TRUNCATION_SUFFIX.trimStart()), texts)
            assertEquals(note, rows[1].id)
            assertTrue(controller.refreshingReplies.value.isEmpty())
            val saved = controller.messages.value.single { it.role == "assistant" }
            assertEquals(clipped, saved.content.single().text)
            return rows.last().also { assertTrue(it.canReadFullMessage) }
          }
          val preview = checkPreview()
          gateway.respondWith("chat.message.get", """{"ok":true,"message":${row(answer)}}""")
          val stale = preview.copy(narrationPrefix = emptyList())
          assertNull(controller.prepareFullMessageRead(owner, controller.selectionGeneration.value, 0L, stale))
          val read = checkNotNull(controller.prepareFullMessageRead(owner, controller.selectionGeneration.value, 0L, preview))
          read.execute()
          assertEquals("Done.", (read.state.value as ChatFullMessageState.Loaded).content.single().text)
          advanceTimeBy(120_001)
          runCurrent()
          assertNull(controller.errorText.value)
          assertEquals(preview.id, checkPreview().id)
          controller.refresh()
          runCurrent()
          assertEquals(preview.id, checkPreview().id)
        }
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun anEarlierCliAnswerDoesNotConfirmTheFollowup() =
    runTest {
      for ((field, value) in listOf("idempotencyKey" to "cli-assistant:a", "runId" to "a")) {
        withPendingRunReplay("claude-cli") {
          assertTrue(send("b"))
          val rows = """
            {"role":"user","content":"a","idempotencyKey":"a:user"},
            {"role":"user","content":"b","idempotencyKey":"b:user"},
            {"role":"assistant","content":"First answer","$field":"$value"}
          """
          gateway.respondWith("chat.history", """{"sessionId":"session-concurrent","messages":[$rows]}""")
          controller.handleGatewayEvent("chat", chatTerminalPayload(owner.sessionKey, "b", 1, assistantText = "Second answer"))
          runCurrent()
          assertEquals(listOf("a", "b", "First answer"), visibleRows().map { it.content.single().text })
          gateway.respondWith(
            "chat.history",
            """{"sessionId":"session-concurrent","messages":[$rows,{"role":"assistant","content":"Second answer","runId":"b"}]}""",
          )
          advanceTimeBy(120_001)
          runCurrent()
          assertEquals(listOf("a", "b", "First answer", "Second answer"), visibleRows().map { it.content.single().text })
          assertNull(controller.errorText.value)
        }
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun expandingAndUpdatingTheFinalRowDoesNotRepeatTheTextAboveTheFollowup() =
    runTest {
      withPendingRunReplay("claude-cli") {
        assertTrue(send("a"))
        emit("a", "Starting.")
        tool("a", "one")
        val note = noteId
        assertTrue(send("b"))
        val users = """{"role":"user","content":"a","idempotencyKey":"a:user"},{"role":"user","content":"b","idempotencyKey":"b:user"}"""
        gateway.respondWith("chat.history", """{"sessionId":"session-concurrent","deltaCursor":"page","messages":[$users]}""")
        terminal("a", "lifecycle-end")
        terminal("b", "lifecycle-end")
        runCurrent()

        fun saved(
          text: String,
          truncated: Boolean,
        ) = """{"role":"assistant","idempotencyKey":"cli-assistant:a","__openclaw":{"id":"final","truncated":$truncated},"content":${JsonPrimitive("Starting.\n\n$text")}}"""

        fun event(row: String) = """{"sessionKey":"${owner.sessionKey}","agentId":"main","message":$row}"""
        val delta = CompletableDeferred<String>()
        gateway.respond("chat.history") { delta.await() }
        controller.handleGatewayEvent("session.message", event(saved("Almost" + CHAT_HISTORY_TRUNCATION_SUFFIX, true)))
        runCurrent()
        val preview = visibleRows().last()
        assertEquals("Almost" + CHAT_HISTORY_TRUNCATION_SUFFIX, preview.content.single().text)
        assertTrue(controller.refreshingReplies.value.isEmpty())
        val full = saved("Almost done.", false)
        gateway.respondWith("chat.message.get", """{"ok":true,"message":$full}""")
        val read = checkNotNull(controller.prepareFullMessageRead(owner, controller.selectionGeneration.value, 0L, preview))
        read.execute()
        val loaded = read.state.value as ChatFullMessageState.Loaded
        assertEquals("Almost done.", loaded.content.single().text)
        delta.complete("""{"kind":"delta","sessionId":"session-concurrent","deltaCursor":"next","messages":[${event(full)}]}""")
        runCurrent()
        val rows = visibleRows()
        assertEquals(listOf("a", "Starting.", "b", "Almost done."), rows.map { it.content.single().text })
        assertEquals(note, rows[1].id)
        assertEquals(preview.id, rows.last().id)
        val other = full.replace("cli-assistant:a", "cli-assistant:b")
        gateway.respondWith("chat.history", """{"sessionId":"session-concurrent","messages":[$users,$other]}""")
        controller.refresh()
        runCurrent()
        assertEquals(listOf("a", "b", "Starting.\n\nAlmost done."), visibleRows().map { it.content.single().text })
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun savedRowKeepsItsPlaceThroughPagingAndLiveDeliveryAfterTheHoldExpires() =
    runTest {
      for (cursor in listOf("newerCursor", "olderCursor", "deltaCursor")) {
        withPendingRunReplay("claude-cli") {
          assertTrue(send("a"))
          emit("a", "Starting.")
          tool("a", "one")
          val id = noteId
          assertTrue(send("b"))
          val users = """{"role":"user","content":"a","idempotencyKey":"a:user"},{"role":"user","content":"b","idempotencyKey":"b:user"}"""
          val saved = """{"role":"assistant","runId":"a","content":"Starting.","__openclaw":{"id":"saved"}}"""
          gateway.respondWith("chat.history", """{"sessionId":"session-concurrent","$cursor":"page","messages":[$users]}""")
          terminal("a", "lifecycle-end")
          terminal("b", "lifecycle-end")
          runCurrent()

          fun checkOrder() {
            val rows = visibleRows()
            assertEquals(listOf("a", "Starting.", "b"), rows.map { it.content.first().text })
            assertEquals(id, rows[1].id)
          }
          checkOrder()
          assertEquals(id, pendingNotes.single().message.id)
          val event = """{"sessionKey":"${owner.sessionKey}","agentId":"main","message":$saved}"""
          val delta = CompletableDeferred<String>()
          if (cursor == "deltaCursor") {
            gateway.respond("chat.history") { delta.await() }
            controller.handleGatewayEvent("session.message", event)
          } else {
            gateway.respond("chat.history") { params ->
              val page = json.parseToJsonElement(checkNotNull(params)).jsonObject["cursor"] == JsonPrimitive("page")
              val rows = if (page) saved else "$users,$saved"
              """{"sessionId":"session-concurrent","messages":[$rows]}"""
            }
            controller.loadHistoryPage(older = cursor == "olderCursor")
          }
          runCurrent()
          checkOrder()
          val row = controller.messages.value.single { it.entryId == "saved" }
          assertEquals(cursor, id, row.id)
          assertTrue(controller.refreshingReplies.value.isEmpty())
          advanceTimeBy(120_001)
          runCurrent()
          checkOrder()
          if (cursor == "deltaCursor") {
            delta.complete("""{"kind":"delta","sessionId":"session-concurrent","deltaCursor":"next","messages":[$event]}""")
            runCurrent()
            checkOrder()
          }
        }
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun livePromptKeepsItsEchoIdAndTheTextAboveTheFollowupAsHistoryCatchesUp() =
    runTest {
      withPendingRunReplay("claude-cli") {
        gateway.respondWith("chat.history", """{"sessionId":"session-concurrent","deltaCursor":"page","defaults":{"modelProvider":"claude-cli","model":"test"},"messages":[]}""")
        controller.refresh()
        runCurrent()
        assertTrue(send("a"))
        emit("a", "Starting.")
        tool("a", "one")
        assertTrue(send("b"))
        val original = visibleRows().map { it.id }
        val delta = CompletableDeferred<String>()
        gateway.respond("chat.history") { delta.await() }
        val events =
          listOf(
            """{"role":"user","content":"a","idempotencyKey":"a:user","timestamp":1000}""",
            """{"role":"user","content":"b","idempotencyKey":"b:user","timestamp":1002}""",
            """{"role":"assistant","content":"Starting.","runId":"a","timestamp":1003}""",
          ).mapIndexed { index, row -> """{"sessionKey":"${owner.sessionKey}","agentId":"main","messageId":"entry-$index","message":$row}""" }
        controller.handleGatewayEvent("session.message", events.first())
        runCurrent()
        val savedPrompt = controller.messages.value.single { it.entryId == "entry-0" }
        assertEquals(original, visibleRows().map { it.id })
        terminal("a", "lifecycle-end")
        terminal("b", "lifecycle-end")
        runCurrent()
        delta.complete("""{"kind":"delta","sessionId":"session-concurrent","deltaCursor":"next","messages":[${events.joinToString()}]}""")
        runCurrent()
        advanceTimeBy(120_001)
        runCurrent()
        val rows = visibleRows()
        assertEquals(listOf("a", "Starting.", "b"), rows.map { it.content.first().text })
        assertEquals(original.first(), savedPrompt.id)
        assertEquals(original, rows.map { it.id })
        assertEquals(listOf("entry-0", "entry-2", "entry-1"), rows.map { it.entryId })
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun startingAnotherConnectionKeepsNotesOnlyForTheSameGatewayAndChat() =
    runTest {
      for (change in listOf("same", "finished", "gateway", "agent", "chat", "retired", "transcript")) {
        val sameChat = change == "same" || change == "finished"
        var connection = ChatCacheScope("gateway-test", 1L)
        withPendingRunReplay("claude-cli", cacheScope = { connection }) {
          assertTrue(send("a"))
          emit("a", "Starting.")
          tool("a", "one")
          assertTrue(send("b"))
          val original = visibleRows().map { it.id }
          val id = noteId
          val history = CompletableDeferred<String>()
          gateway.respond("chat.history") { history.await() }
          if (change == "finished") {
            terminal("a", "lifecycle-end")
            runCurrent()
            assertEquals(id, pendingNotes.single().message.id)
          }
          controller.onDisconnected("offline")
          connection = ChatCacheScope(if (change == "gateway") "other" else "gateway-test", 2L)
          controller.onGatewayScopeChanging(retireRunState = change == "retired")
          controller.restoreSelectedGatewayOfflineState()
          if (sameChat) assertEquals(change, original, visibleRows().map { it.id })
          controller.prepareMainSessionKey(if (change == "agent") "agent:other:node-test" else owner.sessionKey)
          if (change == "chat") controller.switchSession("agent:main:another")
          controller.onGatewayConnected()
          runCurrent()
          if (sameChat || change == "transcript") {
            assertEquals(change, original, visibleRows().map { it.id })
          } else {
            assertFalse(change, visibleRows().any { it.id == id })
          }
          val transcript = if (change == "transcript") "replacement" else "session-concurrent"
          val users = """{"role":"user","content":"a","idempotencyKey":"a:user"},{"role":"user","content":"b","idempotencyKey":"b:user"}"""
          history.complete("""{"sessionId":"$transcript","messages":[$users]}""")
          runCurrent()
          if (!sameChat) {
            assertFalse(change, visibleRows().any { it.id == id })
          } else {
            assertEquals(original, visibleRows().map { it.id })
            gateway.respondWith("chat.history", """{"sessionId":"$transcript","messages":[$users,{"role":"assistant","content":"Starting.","runId":"a"}]}""")
            controller.refresh()
            runCurrent()
            assertTrue(controller.refreshingReplies.value.isEmpty())
            assertEquals(id, savedId)
            assertEquals(original, visibleRows().map { it.id })
          }
        }
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun reconnectRetiresOldTextWhenTheTranscriptChanges() =
    runTest {
      for (ended in listOf(false, true)) {
        withPendingRunReplay("claude-cli") {
          assertTrue(send("a"))
          emit("a", "Starting.")
          tool("a", "one")
          val id = noteId
          val replacement = CompletableDeferred<String>()
          gateway.respond("chat.history") { replacement.await() }
          controller.onDisconnected("offline")
          controller.onGatewayConnected()
          runCurrent()
          if (ended) {
            terminal("a", "session-end")
            runCurrent()
          }
          assertEquals(id, visibleRows().last().id)
          replacement.complete(historyResponse("replacement", listOf(ReplayHistoryMessage("assistant", "New transcript.", 1_000))))
          runCurrent()
          assertEquals("replacement", controller.sessionId.value)
          assertFalse(visibleRows().any { it.id == id })
          assertTrue(controller.refreshingReplies.value.isEmpty())
        }
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun nextToolFollowsTheNoteStillWaitingForHistory() =
    runTest {
      withPendingRunReplay("claude-cli") {
        assertTrue(send("a"))
        assertTrue(send("b"))
        emit("a", "Checking.")
        tool("a", "one")
        terminal("a", "lifecycle-end")
        runCurrent()
        emit("b", "Editing.")
        tool("b", "two")
        val rows = visibleRows()
        assertEquals(pendingNotes.single().message.id, live.visibleNotes.single().afterId)
        assertEquals(listOf("a", "b", "Checking.", "Editing."), rows.map { it.content.first().text })
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun secondToolDuringRecoveryOnlySealsTheNewSuffix() =
    runTest {
      withPendingRunReplay("claude-cli") {
        assertTrue(send("a"))
        emit("a", "Starting.")
        tool("a", "first")
        val id = noteId
        assertTrue(send("b"))
        emit("a", "Starting.\n\nUnconfirmed.")
        val gate = CompletableDeferred<Unit>()
        gateway.respond("chat.history") {
          gate.await()
          historyResponse("session-concurrent", emptyList(), inFlightRun = "a" to "Starting.")
        }

        fun checkRows(expected: List<String>) {
          val rows = visibleRows()
          assertEquals(expected, rows.map { it.content.first().text })
          assertEquals(id, rows[1].id)
          assertEquals("", live.text)
        }
        controller.handleGatewayEvent("seqGap", null)
        runCurrent()
        val before = listOf("a", "Starting.", "b")
        checkRows(before)
        assertTrue(controller.pendingToolCalls.value.isEmpty())
        emit("a", "Starting.\n\nHalfway.")
        tool("a", "second")
        checkRows(before + "Halfway.")
        gate.complete(Unit)
        runCurrent()
        checkRows(before + "Halfway.")
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun overlappingNotesKeepTheirOrderAcrossTwoGapsAndOutOfOrderHistory() =
    runTest {
      withPendingRunReplay("claude-cli") {
        for (id in listOf("a", "b")) assertTrue(send(id))
        for (id in listOf("a", "b")) {
          emit(id, "Note $id")
          tool(id, id)
        }
        val notes = live.visibleNotes
        assertTrue(send("c"))
        val users = controller.messages.value
        val expected = listOf("a", "b", "Note a", "Note b", "c")
        val (first, second) = notes.map { it.message.copy(id = "saved-${it.toolCallId}", idempotencyKey = "cli-assistant:${it.message.runId}:narration:0") }
        for (saved in listOf(emptyList(), listOf(first), listOf(second), listOf(first, second), listOf(second, first))) {
          val partial = withStreamingNotes(users + saved, notes, includePending = false)
          val remaining = notes.filterNot { note -> partial.any { it.id == note.message.id } }
          val visible = withStreamingNotes(partial, remaining)
          assertEquals(expected, visible.map { it.content.first().text })
        }
        controller.handleGatewayEvent("seqGap", null)
        runCurrent()
        assertEquals(expected, visibleRows().map { it.content.first().text })
        emit("a", "Note a\n\nMore.")
        assertEquals(expected, visibleRows().map { it.content.first().text })
        gateway.respondWith("chat.history", historyResponse("session-concurrent", emptyList(), inFlightRun = "a" to "Note a", activeRunIds = listOf("a", "b")))
        controller.handleGatewayEvent("seqGap", null)
        runCurrent()
        assertEquals(notes.map { it.message.id }, live.visibleNotes.sortedBy { it.order }.map { it.message.id })
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun cumulativeReplyAfterReconnectSkipsBothSavedParts() =
    runTest {
      withPendingRunReplay {
        val history =
          """{"sessionId":"session-concurrent","defaults":{"modelProvider":"claude-cli","model":"test"},"inFlightRun":{"runId":"first","textFromMessage":[0,2],"text":""},"sessionInfo":{"hasActiveRun":true,"activeRunIds":["first"]},"messages":[
            {"role":"assistant","runId":"first","content":"Starting."},
            {"role":"user","content":"followup"},
            {"role":"assistant","runId":"first","content":"Halfway."}
          ]}"""
        gateway.respondWith("chat.history", history)
        controller.refresh()
        runCurrent()

        fun checkReply() {
          val rows = visibleRows().map { it.content.first().text }
          assertEquals(listOf("Starting.", "followup", "Halfway.", "Finishing."), rows + live.text.trim())
        }
        val reply = "[[reply_to_current]] Starting.\n\nHalfway.\n\nFinishing."
        emit("first", reply)
        checkReply()
        controller.handleGatewayEvent("seqGap", null)
        runCurrent()
        val gate = CompletableDeferred<Unit>()
        gateway.respond("chat.history") {
          gate.await()
          history
        }
        controller.handleGatewayEvent("seqGap", null)
        runCurrent()
        val interrupted = controller.streamingAssistant.value
        assertTrue(interrupted?.text.isNullOrEmpty())
        emit("first", reply)
        checkReply()
        gate.complete(Unit)
        runCurrent()
        checkReply()
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun sessionToolSealsRestoredTailBeforeAnotherAssistantUpdate() =
    runTest {
      withPendingRunReplay {
        gateway.respondWith(
          "chat.history",
          """{"sessionId":"session-concurrent","defaults":{"modelProvider":"anthropic","model":"test","agentRuntime":{"id":"claude-cli"}},"inFlightRun":{"runId":"first","text":"Starting."},"sessionInfo":{"hasActiveRun":true,"activeRunIds":["first"]},"messages":[{"role":"user","content":"first","timestamp":1000}]}""",
        )
        controller.refresh()
        runCurrent()
        controller.handleGatewayEvent(
          "session.tool",
          """{"sessionKey":"${owner.sessionKey}","runId":"first","stream":"tool","data":{"phase":"start","name":"edit","toolCallId":"edit-1"}}""",
        )
        assertTrue(send("followup"))
        val rows = withStreamingNotes(controller.messages.value, live.visibleNotes)
        assertEquals(listOf("first", "Starting.", "followup"), rows.map { it.content.first().text })
        val note = rows[1]
        val saved = note.copy(id = "saved", runId = null, idempotencyKey = "cli-assistant:first:narration:0")
        val other = saved.copy(id = "other", idempotencyKey = "cli-assistant:other:narration:0")
        assertEquals(listOf("other", note.id), withStreamingNotes(listOf(other, saved), live.visibleNotes).map { it.id })
        assertEquals("", live.text)
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun partialHistoryDoesNotMoveRepeatedNotesAndResetRetiresThem() =
    runTest {
      withPendingRunReplay("anthropic", "claude-cli") {
        assertTrue(send("a"))

        emit("a", "Checking.")
        tool("a", "one")
        assertTrue(send("b"))
        emit("a", "Checking.\n\nChecking.")
        tool("a", "two")
        val notes = live.visibleNotes
        val ids = notes.map { it.message.id }
        val later = notes.last().message.copy(id = "later", idempotencyKey = "cli-assistant:a:interim:s:later")
        val earlier = later.copy(id = "earlier", idempotencyKey = "cli-assistant:a:interim:s:earlier")
        assertEquals(listOf(later), withStreamingNotes(listOf(later), notes, includePending = false))
        assertEquals(ids, withStreamingNotes(listOf(later), notes).map { it.id })
        val users = controller.messages.value.filter { it.role == "user" }
        val full = withStreamingNotes(listOf(users.first(), earlier, users.last(), later), notes, includePending = false)
        assertEquals(listOf(users.first().id, ids.first(), users.last().id, ids.last()), full.map { it.id })
        val narrower = reconcileMessageIds(full, users + later)
        assertEquals(ids.last(), narrower.last().id)
        assertEquals(full.map { it.id }, withStreamingNotes(narrower, notes).map { it.id })
        val second = later.copy(idempotencyKey = "cli-assistant:a:narration:11")
        val call = ChatMessageContent(type = "toolCall", toolActivity = ChatToolActivity("foreign", "edit", null, null, false))
        val tool = later.copy(id = "tool", runId = "b", idempotencyKey = null, content = listOf(call))
        assertEquals(listOf(ids[1], "tool"), withStreamingNotes(listOf(second, tool), notes, includePending = false).map { it.id })
        terminal("a", "lifecycle-end")
        runCurrent()
        assertEquals(notes, pendingNotes)
        emit("b", "Editing.")
        tool("b", "three")
        controller.handleGatewayEvent("seqGap", null)
        runCurrent()
        assertEquals(listOf("a", "Checking.", "b", "Checking.", "Editing."), visibleRows().map { it.content.first().text })
        controller.handleGatewayEvent("sessions.changed", """{"sessionKey":"${owner.sessionKey}","agentId":"main","reason":"reset"}""")
        runCurrent()
        assertTrue(controller.refreshingReplies.value.isEmpty())
        assertEquals(users, visibleRows())
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun firstSavedToolKeepsTheNextNoteBelowIt() =
    runTest {
      withPendingRunReplay("claude-cli") {
        assertTrue(send("a"))

        emit("a", "Starting the check.")
        tool("a", "one")
        emit("a", "Starting the check.\n\nHalfway.")
        tool("a", "two")
        val notes = live.visibleNotes
        gateway.respondWith(
          "chat.history",
          """{"sessionId":"session-concurrent","inFlightRun":{"runId":"a","text":"Starting the check.\n\nHalfway."},"sessionInfo":{"hasActiveRun":true,"activeRunIds":["a"]},"messages":[
            {"role":"user","content":"a","idempotencyKey":"a:user"},
            {"role":"assistant","runId":"a","content":[{"type":"text","text":"Starting "},{"type":"text","text":"the check."},{"type":"toolCall","id":"one","name":"edit","arguments":{}}]}
          ]}""",
        )
        controller.refresh()
        runCurrent()
        val saved = controller.messages.value
        assertEquals(notes.first().message.id, saved.single { it.role == "assistant" }.id)
        val rows = withStreamingNotes(saved, checkNotNull(controller.streamingAssistant.value).visibleNotes)
        assertEquals(listOf("a", "Starting the check.", "Halfway."), rows.map { row -> row.content.mapNotNull { it.text }.joinToString("") })
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun toolBoundariesAreSpecificToClaudeAndKeepTheirOrderUntilHistoryArrives() =
    runTest {
      for (provider in listOf("gemini-cli", "claude-cli", "anthropic")) {
        withPendingRunReplay(provider, if (provider == "anthropic") "claude-cli" else null) {
          assertTrue(send("a"))
          assertTrue(send("b"))
          emit("a", "Checking tools. ")
          tool("a", "one")
          if (provider == "gemini-cli") {
            emit("a", "Checking tools. Done.")
            assertEquals("Checking tools. Done.", controller.streamingAssistant.value?.text)
            assertTrue(
              live.notes
                .isEmpty(),
            )
            return@withPendingRunReplay
          }
          emit("b", "Other.")
          tool("b", "two")
          for (id in listOf("a", "b")) {
            emit(id, if (id == "a") "Checking tools. Done." else "Other. Done.")
            val notes = live.visibleNotes
            val rows = withStreamingNotes(controller.messages.value, notes)
            assertEquals(listOf("a", "b"), rows.filter { it.role == "assistant" }.map { it.runId })
          }
          val id =
            live.notes
              .getValue("two")
              .message.id
          val gate = CompletableDeferred<Unit>()
          var missingReads = if (provider == "anthropic") 2 else 0
          gateway.respond("chat.history") {
            if (missingReads-- > 0) {
              return@respond """{"sessionId":"session-concurrent","messages":[{"role":"user","content":"refresh-$missingReads"}]}"""
            }
            gate.await()
            if (provider == "anthropic") {
              return@respond """{"sessionId":"session-concurrent","messages":[{"role":"assistant","idempotencyKey":"cli-assistant:b:interim:session:reply","content":"Other."}]}"""
            }
            """{"sessionId":"session-concurrent","messages":[{"role":"assistant","runId":"b","content":[{"type":"text","text":"Other."},{"type":"toolCall","id":"two","name":"edit","arguments":{}}]}]}"""
          }
          if (provider == "anthropic") {
            terminal("b", "lifecycle-end")
            runCurrent()
            controller.refresh()
            runCurrent()
            assertEquals(0, missingReads)
            assertEquals(id, pendingNotes.single().message.id)
          }
          terminal("b", "chat-final")
          runCurrent()
          assertEquals(id, pendingNotes.single().message.id)
          gate.complete(Unit)
          runCurrent()
          assertTrue(controller.refreshingReplies.value.isEmpty())
          assertEquals(id, savedId)
        }
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun emptyChatAndAssistantSnapshotsClearPendingOutput() =
    runTest {
      withPendingRunReplay {
        assertTrue(send("run"))
        for (event in listOf("chat", "agent")) {
          text("run")
          assertEquals("Original output", controller.streamingAssistant.value?.text)
          val payload =
            if (event == "chat") {
              chatDeltaPayload(owner.sessionKey, "run", 2, "", "")
            } else {
              """{"sessionKey":"${owner.sessionKey}","runId":"run","stream":"assistant","data":{"text":""}}"""
            }
          controller.handleGatewayEvent(event, payload)
          assertEquals(event, "", controller.streamingAssistant.value?.text)
          assertEquals(1, controller.pendingRunCount.value)
        }
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun followupAdmissionPreservesEmittedOutputAndStopTargetsBothPendingRuns() =
    runTest {
      withPendingRunReplay {
        assertTrue(send("z-original"))
        text("z-original")
        tool("z-original", "tool-original")
        tool("z-original", "tool-original", "input_delta")
        val originalTools = controller.pendingToolCalls.value
        val entered = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        gateway.respond("chat.send") {
          entered.complete(Unit)
          release.await()
          sendAck("a-followup", "started")
        }
        val followup = async { send("a-followup") }
        try {
          runCurrent()
          assertTrue(entered.isCompleted)
          assertEquals(2, controller.pendingRunCount.value)
          assertEquals("Original output", controller.streamingAssistant.value?.text)
          assertEquals(originalTools, controller.pendingToolCalls.value)
          release.complete(Unit)
          assertTrue(followup.await())
          controller.abort()
          runCurrent()
          assertEquals(
            setOf("z-original", "a-followup"),
            gateway.calls
              .filter { it.method == "chat.abort" }
              .map {
                json
                  .parseToJsonElement(requireNotNull(it.paramsJson))
                  .jsonObject
                  .getValue("runId")
                  .jsonPrimitive.content
              }.toSet(),
          )
          assertEquals("Original output", controller.streamingAssistant.value?.text)
          assertEquals(originalTools, controller.pendingToolCalls.value)
        } finally {
          release.complete(Unit)
        }
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun terminalFollowupAcksPreserveTheOriginalRunOutput() =
    runTest {
      for (status in listOf("ok", "timeout", "error")) {
        withPendingRunReplay {
          assertTrue(send("z-original"))
          val entered = CompletableDeferred<Unit>()
          val release = CompletableDeferred<Unit>()
          gateway.respond("chat.send") {
            entered.complete(Unit)
            release.await()
            sendAck("a-followup", status)
          }
          val followup = async { send("a-followup") }
          try {
            runCurrent()
            assertTrue(entered.isCompleted)
            // Re-emission isolates terminal ACK cleanup from admission-time cleanup.
            text("z-original")
            tool("z-original", "tool-original")
            val originalTools = controller.pendingToolCalls.value
            release.complete(Unit)
            assertTrue(followup.await())
            assertEquals(status, 1, controller.pendingRunCount.value)
            assertEquals(status, "Original output", controller.streamingAssistant.value?.text)
            assertEquals(status, originalTools, controller.pendingToolCalls.value)
            if (status != "ok") assertEquals("OpenClaw request failed.", controller.errorText.value)
          } finally {
            release.complete(Unit)
          }
        }
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun otherRunTerminalsPreserveOriginalTextAndRemoveOnlyTheirOwnTools() =
    runTest {
      for (kind in listOf("chat-final", "chat-error", "chat-aborted", "lifecycle-end", "lifecycle-error", "session-end", "stream-error")) {
        withPendingRunReplay {
          assertTrue(send("z-original"))
          assertTrue(send("a-followup"))
          text("z-original")
          tool("z-original", "tool-original")
          tool("z-original", "tool-original", "input_delta")
          val originalTools = controller.pendingToolCalls.value
          tool("a-followup", "tool-followup")
          assertEquals("Original output", controller.streamingAssistant.value?.text)
          assertEquals(2, controller.pendingToolCalls.value.size)
          terminal("a-followup", kind, otherRun = "z-original")
          assertEquals(kind, 1, controller.pendingRunCount.value)
          assertEquals(kind, "Original output", controller.streamingAssistant.value?.text)
          assertEquals(kind, originalTools, controller.pendingToolCalls.value)
        }
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun emittingRunRetirementClearsItsOutputEvenWhileAnotherRunRemainsPending() =
    runTest {
      for (kind in listOf("lifecycle-end", "lifecycle-error", "session-end", "chat-final", "chat-error", "chat-aborted", "stream-error")) {
        withPendingRunReplay {
          assertTrue(send("z-original"))
          assertTrue(send("a-followup"))
          tool("a-followup", "tool-followup")
          val remainingTools = controller.pendingToolCalls.value
          text("z-original")
          tool("z-original", "tool-original")
          terminal("z-original", kind, otherRun = "a-followup")
          assertEquals(kind, 1, controller.pendingRunCount.value)
          assertNull(kind, controller.streamingAssistant.value?.text)
          assertEquals(kind, remainingTools, controller.pendingToolCalls.value)
        }
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun toolResultsCannotRemoveAnotherRunsReusedCallId() =
    runTest {
      withPendingRunReplay {
        assertTrue(send("z-original"))
        assertTrue(send("a-followup"))
        text("z-original")
        tool("z-original", "shared-call")
        tool("a-followup", "shared-call")
        assertEquals(2, controller.pendingToolCalls.value.size)
        val followupTools = controller.pendingToolCalls.value.filter { it.runId == "a-followup" }
        tool("z-original", "shared-call", "result")
        assertEquals("Original output", controller.streamingAssistant.value?.text)
        assertEquals(followupTools, controller.pendingToolCalls.value)
        tool("a-followup", "shared-call", "result")
        assertTrue(controller.pendingToolCalls.value.isEmpty())
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun optimisticPromptsKeepToolDisclosuresThroughDelayedHistoryAndAckRekey() =
    runTest {
      withPendingRunReplay {
        assertTrue(send("z-original"))
        tool("z-original", "original-tool")
        val entered = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        gateway.respond("chat.send") {
          entered.complete(Unit)
          release.await()
          sendAck("canonical-followup", "started")
        }

        fun toolGroups(): Map<String, List<String?>> =
          prepareChatHistory(controller.messages.value, owner.sessionKey, owner.sessionKey)
            .buildTimeline(controller.pendingRunCount.value, controller.toolActivities.value, null)
            .items
            .filterIsInstance<ChatTimelineItem.ToolActivity>()
            .associate { it.disclosureKey to it.tools.map { it.activity }.map { tool -> tool.toolCallId } }
        val expected = mapOf("z-original:user" to listOf("original-tool"), "a-followup:user" to listOf("followup-tool"))
        val followup = async { send("a-followup") }
        try {
          runCurrent()
          assertTrue(entered.isCompleted)
          tool("a-followup", "followup-tool")
          controller.refresh()
          runCurrent()
          assertTrue("History remains delayed while both prompts are optimistic", controller.historyLoading.value)
          assertEquals(2, controller.messages.value.size)
          assertEquals(2, controller.toolActivities.value.size)
          assertEquals(expected, toolGroups())
          val originalPrompt = controller.messages.value.single { it.idempotencyKey == "a-followup:user" }
          text("a-followup")
          val readerKey = requireNotNull(controller.streamingAssistant.value?.readerKey)
          release.complete(Unit)
          assertTrue(followup.await())
          val rekeyed = controller.messages.value.single { it.idempotencyKey == originalPrompt.idempotencyKey }
          assertEquals(originalPrompt.id, rekeyed.id)
          assertEquals("canonical-followup", rekeyed.runId)
          assertEquals(
            "canonical-followup",
            controller.streamingAssistant.value
              ?.owner
              ?.runId,
          )
          assertEquals(readerKey, controller.streamingAssistant.value?.readerKey)
          assertEquals("Original output", controller.streamingAssistant.value?.text)
          assertEquals(expected, toolGroups())

          val response =
            json
              .parseToJsonElement(
                historyResponse(
                  "session-concurrent",
                  listOf(
                    ReplayHistoryMessage("user", "z-original", 1_000, idempotencyKey = "z-original:user"),
                    ReplayHistoryMessage("user", "a-followup", 2_000, idempotencyKey = "a-followup:user"),
                  ),
                  inFlightRun = "canonical-followup" to "",
                  activeRunIds = listOf("z-original", "canonical-followup"),
                ),
              ).jsonObject
          val persisted =
            (response.getValue("messages") as JsonArray).mapIndexed { index, message ->
              JsonObject(
                message.jsonObject + (
                  "__openclaw" to
                    buildJsonObject {
                      put("id", JsonPrimitive("persisted-$index"))
                      put("runId", JsonPrimitive(if (index == 0) "z-original" else "canonical-followup"))
                    }
                ),
              )
            }
          gateway.respondWith("chat.history", JsonObject(response + ("messages" to JsonArray(persisted))).toString())
          controller.refresh()
          runCurrent()
          assertFalse(controller.historyLoading.value)
          assertEquals(listOf("persisted-0", "persisted-1"), controller.messages.value.map { it.entryId })
          assertEquals(expected, toolGroups())
        } finally {
          release.complete(Unit)
        }
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun ackRekeyRetiresEarlyOutputUnderTheCanonicalRunId() =
    runTest {
      withPendingRunReplay {
        assertTrue(send("a-followup"))
        val entered = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        gateway.respond("chat.send") {
          entered.complete(Unit)
          release.await()
          sendAck("canonical-original", "started")
        }
        val original = async { send("z-original") }
        try {
          runCurrent()
          assertTrue(entered.isCompleted)
          text("z-original")
          tool("z-original", "tool-original")
          val originalTools = controller.pendingToolCalls.value
          release.complete(Unit)
          assertTrue(original.await())
          assertEquals("Original output", controller.streamingAssistant.value?.text)
          assertEquals(originalTools.map { it.copy(runId = "canonical-original") }, controller.pendingToolCalls.value)
          terminal("canonical-original", "lifecycle-end")
          assertEquals(1, controller.pendingRunCount.value)
          assertNull(controller.streamingAssistant.value?.text)
          assertTrue(controller.pendingToolCalls.value.isEmpty())
        } finally {
          release.complete(Unit)
        }
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun inactiveRunCompletionDoesNotClearTheCurrentSessionsUnattributedOutput() =
    runTest {
      for (completion in listOf("ack", "terminal")) {
        withPendingRunReplay {
          val entered = CompletableDeferred<Unit>()
          val release = CompletableDeferred<Unit>()
          gateway.respond("chat.send") {
            entered.complete(Unit)
            release.await()
            sendAck("z-original", "started")
          }
          val pending = async { send("z-original") }
          try {
            runCurrent()
            assertTrue(entered.isCompleted)
            if (completion == "terminal") {
              release.complete(Unit)
              assertTrue(pending.await())
            }
            val currentSession = "agent:other:current-chat"
            controller.switchSession(currentSession)
            runCurrent()
            assertEquals(currentSession, controller.sessionKey.value)
            assertEquals(0, controller.pendingRunCount.value)
            controller.handleGatewayEvent(
              "agent",
              buildJsonObject {
                put("sessionKey", JsonPrimitive(currentSession))
                put("stream", JsonPrimitive("assistant"))
                put("data", buildJsonObject { put("text", JsonPrimitive("Current session output")) })
              }.toString(),
            )
            assertEquals("Current session output", controller.streamingAssistant.value?.text)
            if (completion == "ack") {
              release.complete(Unit)
              assertTrue(pending.await())
            } else {
              terminal("z-original", "chat-final")
            }
            runCurrent()
            assertEquals(completion, "Current session output", controller.streamingAssistant.value?.text)
          } finally {
            release.complete(Unit)
          }
        }
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun terminalBeforeSendSettlementKeepsTheCurrentSessionsLiveOutput() =
    runTest {
      for (status in listOf("ok", "timeout", "error")) {
        withPendingRunReplay {
          val entered = CompletableDeferred<Unit>()
          val release = CompletableDeferred<Unit>()
          gateway.respond("chat.send") {
            entered.complete(Unit)
            release.await()
            sendAck("z-original", status)
          }
          val pending = async { send("z-original") }
          try {
            runCurrent()
            assertTrue(entered.isCompleted)
            val currentSession = "agent:other:current-chat"
            controller.switchSession(currentSession)
            runCurrent()
            assertEquals(currentSession, controller.sessionKey.value)
            assertEquals(0, controller.pendingRunCount.value)
            controller.handleGatewayEvent(
              "agent",
              """{"sessionKey":"$currentSession","stream":"assistant","data":{"text":"Current session output"}}""",
            )
            controller.handleGatewayEvent(
              "agent",
              """{"sessionKey":"$currentSession","stream":"tool","data":{"phase":"start","name":"edit","toolCallId":"current-tool"}}""",
            )
            val currentTools = controller.pendingToolCalls.value
            assertEquals(1, currentTools.size)

            // A terminal can retire the projection while its asynchronous send settlement waits.
            terminal("z-original", "chat-error")
            runCurrent()
            assertEquals("Current session output", controller.streamingAssistant.value?.text)
            assertEquals(currentTools, controller.pendingToolCalls.value)

            release.complete(Unit)
            assertTrue(pending.await())
            runCurrent()
            assertEquals(status, "Current session output", controller.streamingAssistant.value?.text)
            assertEquals(status, currentTools, controller.pendingToolCalls.value)
            assertEquals(currentSession, controller.sessionKey.value)
          } finally {
            release.complete(Unit)
          }
        }
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun cleanRunStreamsV3AndV4DeltasThenConvergesToHistoryWithoutDuplicates() =
    runTest {
      val gateway = ScriptedGateway(json)
      gateway.respondChatSend(status = "started")
      val controller = loadController(gateway)

      assertTrue(controller.sendMessageAwaitAcceptance("Hello there", "off", emptyList()))
      val runId = requireNotNull(gateway.lastRunId)
      assertEquals(1, controller.pendingRunCount.value)
      val optimisticUserId =
        controller.messages.value
          .single { it.role == "user" }
          .id

      // V3 deltas carry the accumulated message without v4's deltaText field.
      controller.handleGatewayEvent("chat", chatDeltaPayload("main", runId, 1, null, "Str"))
      assertEquals("Str", controller.streamingAssistant.value?.text)
      controller.handleGatewayEvent(
        "chat",
        chatDeltaPayload("main", runId, 2, "eamed reply.", "Streamed reply."),
      )
      assertEquals("Streamed reply.", controller.streamingAssistant.value?.text)

      gateway.respondWith(
        "chat.history",
        historyResponse(
          sessionId = "session-1",
          messages =
            listOf(
              ReplayHistoryMessage("user", "Hello there", 1_000, idempotencyKey = "$runId:user"),
              ReplayHistoryMessage("assistant", "Streamed reply.", 2_000),
            ),
        ),
      )
      controller.handleGatewayEvent(
        "chat",
        chatTerminalPayload("main", runId, seq = 3, assistantText = "Streamed reply."),
      )
      advanceUntilIdle()

      assertEquals(
        listOf("user" to "Hello there", "assistant" to "Streamed reply."),
        transcript(controller),
      )
      // Gateway copy replaces the optimistic echo in place: same row identity, no duplicate.
      assertEquals(
        optimisticUserId,
        controller.messages.value
          .single { it.role == "user" }
          .id,
      )
      assertEquals(0, controller.pendingRunCount.value)
      assertNull(controller.streamingAssistant.value?.text)
      assertNull(controller.errorText.value)
      assertEquals("session-1", controller.sessionId.value)
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun duplicateDeltaAndTerminalDeliveryProducesNoDuplicateRows() =
    runTest {
      val gateway = ScriptedGateway(json)
      gateway.respondChatSend(status = "started")
      val controller = loadController(gateway)

      assertTrue(controller.sendMessageAwaitAcceptance("dedupe me", "off", emptyList()))
      val runId = requireNotNull(gateway.lastRunId)

      val delta = chatDeltaPayload("main", runId, 1, "Only once.", "Only once.")
      controller.handleGatewayEvent("chat", delta)
      controller.handleGatewayEvent("chat", delta)
      assertEquals("Only once.", controller.streamingAssistant.value?.text)

      gateway.respondWith(
        "chat.history",
        historyResponse(
          sessionId = "session-1",
          messages =
            listOf(
              ReplayHistoryMessage("user", "dedupe me", 1_000, idempotencyKey = "$runId:user"),
              ReplayHistoryMessage("assistant", "Only once.", 2_000),
            ),
        ),
      )
      val terminal = chatTerminalPayload("main", runId, seq = 2, assistantText = "Only once.")
      controller.handleGatewayEvent("chat", terminal)
      advanceUntilIdle()
      val idsAfterFirstTerminal = controller.messages.value.map { it.id }
      val historyCallsAfterFirstTerminal = gateway.callCount("chat.history")

      // Once ownership resolves, redelivered terminal events are ignored.
      controller.handleGatewayEvent("chat", terminal)
      advanceUntilIdle()

      assertEquals(historyCallsAfterFirstTerminal, gateway.callCount("chat.history"))
      assertEquals(
        listOf("user" to "dedupe me", "assistant" to "Only once."),
        transcript(controller),
      )
      // Row identities stay stable across the duplicate refresh.
      assertEquals(idsAfterFirstTerminal, controller.messages.value.map { it.id })
      assertEquals(0, controller.pendingRunCount.value)
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun optimisticAckTimeoutDiscardsUserEchoUnderVirtualTime() =
    runTest {
      val gateway = ScriptedGateway(json)
      gateway.respondChatSend(status = "started")
      val controller = loadController(gateway)

      assertTrue(controller.sendMessageAwaitAcceptance("never answered", "off", emptyList()))
      assertEquals(1, controller.pendingRunCount.value)

      // One virtual millisecond before the 120s ack deadline nothing changes.
      advanceTimeBy(119_999)
      runCurrent()
      assertEquals(1, controller.pendingRunCount.value)
      assertTrue(transcript(controller).contains("user" to "never answered"))
      assertNull(controller.errorText.value)

      advanceTimeBy(1)
      runCurrent()
      assertEquals(0, controller.pendingRunCount.value)
      assertFalse(transcript(controller).contains("user" to "never answered"))
      assertEquals("Timed out waiting for a reply; try again or refresh.", controller.errorText.value)
    }

  @Test
  fun failedTerminalKeepsAcceptedUserUntilHistoryConfirmsIt() = assertFailedTerminalRemainsVisible()

  @Test
  fun lifecycleErrorBeforeChatTerminalKeepsFailureVisible() = assertFailedTerminalRemainsVisible(priorTerminalEvent = "agent")

  @Test
  fun sessionTerminalBeforeChatTerminalKeepsFailureVisible() = assertFailedTerminalRemainsVisible(priorTerminalEvent = "sessions.changed")

  @Test
  fun rekeyedRunFailureRemainsVisibleAfterLifecycleRetirement() = assertFailedTerminalRemainsVisible(priorTerminalEvent = "agent", rekey = true)

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun adoptedRunFailureRemainsVisibleAfterLifecycleRetirement() =
    runTest {
      val gateway = ScriptedGateway(json)
      gateway.respondWith("chat.history", historyResponse("session-1", emptyList(), inFlightRun = "restored-run" to ""))
      val controller = newController(gateway)
      controller.load("main")
      runCurrent()
      assertEquals(1, controller.pendingRunCount.value)

      gateway.respondWith("chat.history", historyResponse("session-1", emptyList()))
      controller.handleGatewayEvent(
        "agent",
        """{"sessionKey":"main","runId":"restored-run","seq":1,"stream":"lifecycle","data":{"phase":"error","error":"Preparation failed"}}""",
      )
      controller.handleGatewayEvent(
        "chat",
        """{"sessionKey":"main","runId":"restored-run","seq":2,"state":"error","errorMessage":"Preparation failed"}""",
      )
      runCurrent()

      assertEquals(0, controller.pendingRunCount.value)
      assertEquals("Preparation failed", controller.errorText.value)
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun retiredRunFailureDoesNotOverrideNewerCompletedRun() =
    runTest {
      val gateway = ScriptedGateway(json)
      gateway.respondChatSend(status = "started")
      val controller = loadController(gateway)

      assertTrue(controller.sendMessageAwaitAcceptance("first", "off", emptyList()))
      val firstRunId = requireNotNull(gateway.lastRunId)
      controller.handleGatewayEvent(
        "agent",
        """{"sessionKey":"main","runId":"$firstRunId","seq":1,"stream":"lifecycle","data":{"phase":"error","error":"Preparation failed"}}""",
      )
      assertTrue(controller.sendMessageAwaitAcceptance("second", "off", emptyList()))
      val secondRunId = requireNotNull(gateway.lastRunId)
      gateway.respondWith(
        "chat.history",
        historyResponse(
          "session-1",
          listOf(
            ReplayHistoryMessage("user", "first", 1_000, idempotencyKey = "$firstRunId:user"),
            ReplayHistoryMessage("user", "second", 2_000, idempotencyKey = "$secondRunId:user"),
            ReplayHistoryMessage("assistant", "second done", 3_000),
          ),
        ),
      )
      controller.handleGatewayEvent("chat", chatTerminalPayload("main", secondRunId, seq = 1, assistantText = "second done"))
      runCurrent()

      controller.handleGatewayEvent(
        "chat",
        """{"sessionKey":"main","runId":"$firstRunId","seq":2,"state":"error","errorMessage":"Preparation failed"}""",
      )
      runCurrent()

      assertEquals(0, controller.pendingRunCount.value)
      assertNull(controller.errorText.value)
      assertEquals(listOf("user" to "first", "user" to "second", "assistant" to "second done"), transcript(controller))
    }

  @OptIn(ExperimentalCoroutinesApi::class)
  private fun assertFailedTerminalRemainsVisible(
    priorTerminalEvent: String? = null,
    rekey: Boolean = false,
  ) = runTest {
    val gateway = ScriptedGateway(json)
    gateway.respondChatSend(status = "started")
    var clientRunId: String? = null
    if (rekey) {
      gateway.respond("chat.send") { paramsJson ->
        clientRunId =
          json
            .parseToJsonElement(requireNotNull(paramsJson))
            .jsonObject
            .getValue("idempotencyKey")
            .jsonPrimitive.content
        """{"runId":"canonical-run","status":"started"}"""
      }
    }
    gateway.respondWith("chat.history", historyResponse("session-1", emptyList()))
    val controller = loadController(gateway)

    assertTrue(controller.sendMessageAwaitAcceptance("failed send", "off", emptyList()))
    val runId = if (rekey) "canonical-run" else requireNotNull(gateway.lastRunId)
    when (priorTerminalEvent) {
      "agent" -> {
        controller.handleGatewayEvent(
          "agent",
          """{"sessionKey":"main","runId":"$runId","seq":1,"stream":"lifecycle","data":{"phase":"error","error":"Preparation failed"}}""",
        )
      }

      "sessions.changed" -> {
        controller.handleGatewayEvent(
          "sessions.changed",
          """{"sessionKey":"main","agentId":"main","phase":"error","runId":"$runId","session":{"key":"main","agentId":"main","status":"failed","lastRunId":"$runId","lastRunError":"Preparation failed","hasActiveRun":false,"activeRunIds":[]}}""",
        )
      }
    }
    val terminal =
      if (priorTerminalEvent == null) {
        chatTerminalPayload("main", runId, seq = 2, state = "error")
      } else {
        """{"sessionKey":"main","runId":"$runId","seq":2,"state":"error","errorMessage":"Preparation failed"}"""
      }
    val expectedError = if (priorTerminalEvent == null) "Chat failed" else "Preparation failed"
    controller.handleGatewayEvent("chat", terminal)
    runCurrent()

    assertEquals(0, controller.pendingRunCount.value)
    assertTrue(transcript(controller).contains("user" to "failed send"))
    assertEquals(expectedError, controller.errorText.value)

    gateway.respondWith(
      "chat.history",
      historyResponse(
        "session-1",
        listOf(ReplayHistoryMessage("user", "failed send", 1_000, idempotencyKey = "${clientRunId ?: runId}:user")),
      ),
    )
    advanceTimeBy(750)
    runCurrent()
    assertEquals(listOf("user" to "failed send"), transcript(controller))
    assertEquals(expectedError, controller.errorText.value)
  }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun lateSideAnswerSettlesTheParkedSendWithoutHistory() =
    runTest {
      val gateway = ScriptedGateway(json)
      gateway.respondChatSend(status = "started")
      val controller = loadController(gateway)
      assertTrue(controller.sendMessageAwaitAcceptance("/btw what changed?", "off", emptyList()))
      val runId = requireNotNull(gateway.lastRunId)
      advanceTimeBy(120_001)
      runCurrent()
      assertEquals(
        ChatOutboxStatus.Failed,
        controller.outboxItems.value
          .single()
          .status,
      )

      controller.handleGatewayEvent("chat.side_result", """{"kind":"btw","sessionKey":"main","runId":"$runId","text":"The build passed."}""")
      controller.handleGatewayEvent("chat", chatTerminalPayload("main", runId, seq = 2))
      runCurrent()
      val question = controller.messages.value.single()
      assertEquals("The build passed.", controller.sideAnswers.value[question.id])
      assertTrue(controller.outboxItems.value.isEmpty())
      assertNull(controller.errorText.value)
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun messageLessSuccessfulTerminalResolvesAfterUserPersists() =
    runTest {
      val gateway = ScriptedGateway(json)
      gateway.respondChatSend(status = "started")
      val controller = loadController(gateway)

      assertTrue(controller.sendMessageAwaitAcceptance("no output", "off", emptyList()))
      val runId = requireNotNull(gateway.lastRunId)
      gateway.respondWith(
        "chat.history",
        historyResponse(
          "session-1",
          listOf(ReplayHistoryMessage("user", "no output", 1_000, idempotencyKey = "$runId:user")),
        ),
      )
      controller.handleGatewayEvent("chat", chatTerminalPayload("main", runId, seq = 1))
      runCurrent()

      assertEquals(listOf("user" to "no output"), transcript(controller))
      assertEquals(0, controller.pendingRunCount.value)
      assertNull(controller.errorText.value)

      advanceTimeBy(120_000)
      runCurrent()
      assertEquals(listOf("user" to "no output"), transcript(controller))
      assertNull(controller.errorText.value)
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun reconnectMidRunClearsTransientStateAndHistoryConverges() =
    runTest {
      val gateway = ScriptedGateway(json)
      gateway.respondChatSend(status = "started")
      val controller = loadController(gateway)

      assertTrue(controller.sendMessageAwaitAcceptance("survive reconnect", "off", emptyList()))
      val runId = requireNotNull(gateway.lastRunId)
      val optimisticUserId =
        controller.messages.value
          .single { it.role == "user" }
          .id

      controller.handleGatewayEvent(
        "chat",
        chatDeltaPayload("main", runId, 1, "partial ans", "partial ans"),
      )
      controller.handleGatewayEvent(
        "agent",
        """{"sessionKey":"main","runId":"$runId","seq":2,"ts":10,"stream":"tool","data":{"phase":"start","name":"exec","toolCallId":"tool-1"}}""",
      )
      assertEquals("partial ans", controller.streamingAssistant.value?.text)
      assertEquals(1, controller.pendingToolCalls.value.size)

      controller.onDisconnected("connection lost")
      assertNull(controller.streamingAssistant.value?.text)
      assertEquals(0, controller.pendingRunCount.value)
      assertTrue(controller.pendingToolCalls.value.isEmpty())
      assertNull(controller.sessionId.value)
      assertFalse(controller.healthOk.value)
      // The local echo stays rendered until the next history load resolves it.
      assertTrue(transcript(controller).contains("user" to "survive reconnect"))

      controller.handleGatewayEvent("health", null)
      gateway.respondWith(
        "chat.history",
        historyResponse(
          sessionId = "session-1",
          messages =
            listOf(
              ReplayHistoryMessage("user", "survive reconnect", 1_000, idempotencyKey = "$runId:user"),
              ReplayHistoryMessage("assistant", "Recovered reply.", 2_000),
            ),
        ),
      )
      controller.refresh()
      advanceUntilIdle()

      assertEquals(
        listOf("user" to "survive reconnect", "assistant" to "Recovered reply."),
        transcript(controller),
      )
      assertEquals(
        optimisticUserId,
        controller.messages.value
          .single { it.role == "user" }
          .id,
      )
      assertEquals("session-1", controller.sessionId.value)

      // Disconnect cancelled the 120s ack timer: the converged transcript must not decay.
      advanceTimeBy(120_000)
      runCurrent()
      assertNull(controller.errorText.value)
      assertEquals(2, controller.messages.value.size)
    }

  @Test
  fun concurrentRunsKeepReusedToolIdsAndTheirOwnCompletion() =
    runTest {
      withPendingRunReplay {
        assertTrue(send("z-original"))
        assertTrue(send("a-followup"))
        tool("z-original", "shared")
        tool("a-followup", "shared")
        assertEquals(
          setOf("z-original", "a-followup"),
          controller.pendingToolCalls.value
            .map { it.runId }
            .toSet(),
        )
        tool("z-original", "shared", "result")
        assertEquals(
          "a-followup",
          controller.pendingToolCalls.value
            .single()
            .runId,
        )
        assertEquals(2, controller.toolActivities.value.size)
        terminal("z-original", "lifecycle-end")
        assertEquals(
          "a-followup",
          controller.toolActivities.value
            .single()
            .runId,
        )
      }
    }

  @Test
  fun liveEditDiffCreatesAndUpdatesPendingToolUntilResult() =
    runTest {
      val gateway = ScriptedGateway(json)
      gateway.respondChatSend(status = "started")
      val controller = loadController(gateway)
      assertTrue(controller.sendMessageAwaitAcceptance("edit the file", "off", emptyList()))
      val runId = requireNotNull(gateway.lastRunId)

      controller.handleGatewayEvent(
        "agent",
        """{"sessionKey":"main","runId":"$runId","ts":10,"stream":"tool","data":{"phase":"input_delta","name":"edit","toolCallId":"tool-1","diff":{"added":4,"removed":1}}}""",
      )
      assertEquals(
        ChatDiffStat(added = 4, removed = 1),
        controller.pendingToolCalls.value
          .single()
          .liveDiff,
      )

      controller.handleGatewayEvent(
        "agent",
        """{"sessionKey":"main","runId":"$runId","ts":11,"stream":"tool","data":{"phase":"input_delta","name":"edit","toolCallId":"tool-1","diff":{"added":8,"removed":2}}}""",
      )
      controller.handleGatewayEvent(
        "agent",
        """{"sessionKey":"main","runId":"$runId","ts":12,"stream":"tool","data":{"phase":"start","name":"edit","toolCallId":"tool-1","args":{"path":"a.kt"}}}""",
      )
      assertEquals(
        ChatDiffStat(added = 8, removed = 2),
        controller.pendingToolCalls.value
          .single()
          .liveDiff,
      )

      controller.handleGatewayEvent(
        "agent",
        """{"sessionKey":"main","runId":"$runId","ts":13,"stream":"tool","data":{"phase":"result","name":"edit","toolCallId":"tool-1","isError":true}}""",
      )
      assertTrue(controller.pendingToolCalls.value.isEmpty())
      val completed = controller.toolActivities.value.single()
      assertTrue(completed.isComplete)
      assertEquals(true, completed.isError)
      assertEquals(runId, completed.runId)
      assertEquals(ChatDiffStat(added = 8, removed = 2), completed.liveDiff)
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun staleHistoryResponseIsDroppedByGenerationTracking() =
    runTest {
      val gateway = ScriptedGateway(json)
      val controller = newController(gateway)

      gateway.respondWith(
        "chat.history",
        historyResponse(
          sessionId = "session-main",
          messages = listOf(ReplayHistoryMessage("assistant", "main transcript", 1_000)),
        ),
      )
      controller.load("main")
      advanceUntilIdle()
      assertEquals(listOf("assistant" to "main transcript"), transcript(controller))

      // Gate the next "main" history fetch so its response arrives after a session switch.
      val staleMainGate = CompletableDeferred<Unit>()
      gateway.respond("chat.history") { paramsJson ->
        when (gateway.sessionKeyOf(paramsJson)) {
          "other" -> {
            historyResponse(
              sessionId = "session-other",
              messages = listOf(ReplayHistoryMessage("assistant", "other transcript", 3_000)),
            )
          }

          else -> {
            staleMainGate.await()
            historyResponse(
              sessionId = "session-main",
              messages = listOf(ReplayHistoryMessage("assistant", "stale main row", 9_000)),
            )
          }
        }
      }

      controller.handleGatewayEvent(
        "session.message",
        sessionMessagePayload("main"),
      )
      runCurrent() // history refetch for "main" is now suspended on the gate
      assertEquals(2, gateway.callCount("chat.history"))

      controller.switchSession("other")
      advanceUntilIdle()
      assertEquals(listOf("assistant" to "other transcript"), transcript(controller))
      assertEquals("session-other", controller.sessionId.value)

      staleMainGate.complete(Unit)
      advanceUntilIdle()

      // The stale "main" response resolved after the switch and must be dropped.
      assertEquals(listOf("assistant" to "other transcript"), transcript(controller))
      assertEquals("session-other", controller.sessionId.value)
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun loadOfCurrentLiveSessionDoesNotRefreshOrMarkHistoryLoading() =
    runTest {
      val gateway = ScriptedGateway(json)
      val controller = newController(gateway)

      gateway.respondWith(
        "chat.history",
        historyResponse(
          sessionId = "session-main",
          messages = listOf(ReplayHistoryMessage("assistant", "main transcript", 1_000)),
        ),
      )
      controller.load("main")
      advanceUntilIdle()
      val historyCallsAfterLiveLoad = gateway.callCount("chat.history")
      assertFalse(controller.historyLoading.value)
      assertEquals(listOf("assistant" to "main transcript"), transcript(controller))

      gateway.respond("sessions.patch") { error("rename unavailable") }
      assertFalse(controller.patchSession(ChatSessionPatch(key = "main", label = "Renamed")))
      assertEquals("rename unavailable", controller.errorText.value)

      controller.loadCurrent("main")

      assertEquals("rename unavailable", controller.errorText.value)
      assertEquals(historyCallsAfterLiveLoad, gateway.callCount("chat.history"))
      assertFalse(controller.historyLoading.value)
      assertEquals(listOf("assistant" to "main transcript"), transcript(controller))
    }

  private fun emptyState(controller: ChatController) =
    emptyChatState(
      historyLoading = controller.historyLoading.value,
      historyAccess = controller.historyAccess.value,
      healthOk = controller.healthOk.value,
      gatewayOffline = false,
    )

  private fun refuseHistory(gateway: ScriptedGateway) =
    gateway.respond("chat.history") {
      throw GatewayRequestRejected(
        ErrorShape("UNAVAILABLE", "history refused", GatewayErrorDetails(null, false, null, retryable = true, retryAfterMs = 250), retryable = true),
      )
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun persistentHistoryRefusalLeavesChatUnloadedUntilRefreshSucceeds() =
    runTest {
      val gateway = ScriptedGateway(json)
      val controller = newController(gateway)
      refuseHistory(gateway)
      controller.load("main")
      advanceUntilIdle()

      assertEquals(6, gateway.callCount("chat.history"))
      assertFalse(controller.historyLoading.value)
      assertEquals("UNAVAILABLE: history refused", controller.errorText.value)
      assertFalse(controller.healthOk.value)
      assertEquals(EmptyChatState.HistoryUnavailable, emptyState(controller))

      gateway.respond("chat.history") { throw GatewayRequestOutcomeUnknown("request timeout") }
      controller.refresh()
      advanceUntilIdle()
      assertEquals(EmptyChatState.NotReady, emptyState(controller))

      gateway.respondWith("chat.history", historyResponse(sessionId = "session-main", messages = emptyList()))
      controller.refresh()
      advanceUntilIdle()

      assertEquals(EmptyChatState.Ready, emptyState(controller))
      assertNull(controller.errorText.value)
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun refusedReloadAfterRewindEndsTheLoadItReplaced() =
    runTest {
      val gateway = ScriptedGateway(json)
      val controller = newController(gateway)
      val rewind = """{"sessionKey":"main","agentId":"main","reason":"rewind"}"""
      refuseHistory(gateway)
      controller.load("main")
      runCurrent()
      assertTrue(controller.historyLoading.value)
      controller.handleGatewayEvent("sessions.changed", rewind)
      advanceUntilIdle()

      assertFalse(controller.historyLoading.value)
      assertEquals("UNAVAILABLE: history refused", controller.errorText.value)
      assertEquals(EmptyChatState.HistoryUnavailable, emptyState(controller))

      gateway.respondWith("chat.history", historyResponse(sessionId = "session-main", messages = listOf(ReplayHistoryMessage("assistant", "kept", 1_000))))
      controller.handleGatewayEvent("sessions.changed", rewind)
      advanceUntilIdle()
      assertEquals(listOf("assistant" to "kept"), transcript(controller))
      assertNull(controller.errorText.value)
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun refusedRefreshOfAnEmptyChatReplacesItsStarterPrompts() =
    runTest {
      val gateway = ScriptedGateway(json)
      val controller = newController(gateway)
      val empty = historyResponse(sessionId = "session-main", messages = emptyList())
      gateway.respondWith("chat.history", empty)
      controller.load("main")
      advanceUntilIdle()
      assertEquals(EmptyChatState.Ready, emptyState(controller))

      gateway.respond("chat.history") { throw GatewayRequestOutcomeUnknown("request timeout") }
      val readsBeforeEvent = gateway.callCount("chat.history")
      controller.handleGatewayEvent("sessions.changed", """{"sessionKey":"main","agentId":"main","phase":"message"}""")
      advanceUntilIdle()
      assertTrue(gateway.callCount("chat.history") > readsBeforeEvent)
      assertEquals(EmptyChatState.Ready, emptyState(controller))

      refuseHistory(gateway)
      controller.refresh()
      runCurrent()
      assertTrue(controller.historyLoading.value)
      assertEquals(EmptyChatState.Ready, emptyState(controller))
      advanceUntilIdle()
      assertTrue(controller.healthOk.value)
      assertEquals(EmptyChatState.HistoryUnavailable, emptyState(controller))

      gateway.respondWith("chat.history", empty)
      controller.refresh()
      advanceUntilIdle()
      assertEquals(EmptyChatState.Ready, emptyState(controller))
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun sameSessionLoadPreservesActionErrorWhileHistoryIsPending() =
    runTest {
      val gateway = ScriptedGateway(json)
      val controller = newController(gateway)
      val releaseHistory = CompletableDeferred<Unit>()
      gateway.respond("chat.history") {
        releaseHistory.await()
        historyResponse(
          sessionId = "session-main",
          messages = listOf(ReplayHistoryMessage("assistant", "main transcript", 1_000)),
        )
      }
      gateway.respond("sessions.patch") { error("rename unavailable") }

      try {
        controller.load("main")
        runCurrent()
        assertTrue(controller.historyLoading.value)
        assertFalse(controller.patchSession(ChatSessionPatch(key = "main", label = "Renamed")))
        assertEquals("rename unavailable", controller.errorText.value)

        controller.load("main")
        assertEquals("rename unavailable", controller.errorText.value)
        releaseHistory.complete(Unit)
        advanceUntilIdle()

        assertFalse(controller.historyLoading.value)
        assertEquals(listOf("assistant" to "main transcript"), transcript(controller))
        assertEquals("rename unavailable", controller.errorText.value)

        controller.refresh()
        advanceUntilIdle()
        assertNull(controller.errorText.value)
      } finally {
        releaseHistory.complete(Unit)
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun automaticMainAdoptionRefreshPreservesActionError() =
    runTest {
      val key = "agent:main:node-device"
      val adoptionStarted = CompletableDeferred<Unit>()
      val releaseAdoption = CompletableDeferred<Unit>()
      val gateway = ScriptedGateway(json)
      gateway.respondWith("chat.history", historyResponse("session-main", listOf(ReplayHistoryMessage("assistant", "main transcript", 1_000))))
      gateway.respond("sessions.describe") {
        adoptionStarted.complete(Unit)
        releaseAdoption.await()
        """{"session":{"key":"$key","sessionId":"session-main","agentId":"main","label":"OpenClaw App","archived":false}}"""
      }
      gateway.respond("sessions.patch") { error("rename unavailable") }
      val controller =
        createChatController(
          cacheScope = { ChatCacheScope(gatewayId = "gateway-a", connectionGeneration = 1) },
          requestGateway = gateway::request,
        )
      try {
        controller.load(key)
        runCurrent()
        controller.onGatewayConnected(MainSessionBinding(key, "OpenClaw App"))
        runCurrent()
        assertTrue(adoptionStarted.isCompleted)
        assertFalse(controller.patchSession(ChatSessionPatch(key = key, label = "Renamed")))
        assertEquals("rename unavailable", controller.errorText.value)

        releaseAdoption.complete(Unit)
        runCurrent()

        assertEquals("rename unavailable", controller.errorText.value)
        assertEquals(2, gateway.callCount("chat.history"))
        assertFalse(controller.historyLoading.value)
        assertEquals(listOf("assistant" to "main transcript"), transcript(controller))
      } finally {
        releaseAdoption.complete(Unit)
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun explicitRefreshFetchesAfterSameSessionLoadGate() =
    runTest {
      val gateway = ScriptedGateway(json)
      val controller = newController(gateway)

      gateway.respondWith(
        "chat.history",
        historyResponse(
          sessionId = "session-main",
          messages = listOf(ReplayHistoryMessage("assistant", "main transcript", 1_000)),
        ),
      )
      controller.load("main")
      advanceUntilIdle()
      val historyCallsAfterLiveLoad = gateway.callCount("chat.history")

      controller.loadCurrent("main")
      assertEquals(historyCallsAfterLiveLoad, gateway.callCount("chat.history"))

      gateway.respondWith(
        "chat.history",
        historyResponse(
          sessionId = "session-main",
          messages = listOf(ReplayHistoryMessage("assistant", "refreshed transcript", 2_000)),
        ),
      )
      controller.refresh()
      advanceUntilIdle()

      assertEquals(historyCallsAfterLiveLoad + 1, gateway.callCount("chat.history"))
      assertEquals(listOf("assistant" to "refreshed transcript"), transcript(controller))
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun loadOfCurrentUnhealthyLiveSessionRefreshesToRecoverHealth() =
    runTest {
      val gateway = ScriptedGateway(json)
      val controller = newController(gateway)
      gateway.respond("health") { error("gateway down") }
      gateway.respondWith(
        "chat.history",
        historyResponse(
          sessionId = "session-main",
          messages = listOf(ReplayHistoryMessage("assistant", "main transcript", 1_000)),
        ),
      )

      controller.load("main")
      advanceUntilIdle()
      assertFalse(controller.healthOk.value)
      assertFalse(controller.historyLoading.value)

      controller.loadCurrent("main")

      assertTrue(controller.historyLoading.value)
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun externalTranscriptEventsRefreshIdleHistory() =
    runTest {
      val sessionKey = "agent:main:node-voice-test"
      val initial =
        listOf(
          ReplayHistoryMessage("user", "first question", 1_000, entryId = "voice-1"),
          ReplayHistoryMessage("assistant", "first answer", 2_000, entryId = "voice-2"),
        )
      val updated =
        initial +
          listOf(
            ReplayHistoryMessage("user", "second question", 3_000, entryId = "voice-3"),
            ReplayHistoryMessage("assistant", "second answer", 4_000, entryId = "voice-4"),
          )
      val events =
        listOf(
          "session.message" to sessionMessagePayload(sessionKey),
          "session.message" to
            """{"sessionKey":"$sessionKey","agentId":"main","messageId":"voice-4","messageSeq":4,"message":{"role":"assistant","content":[{"type":"text","text":"second answer"}]}}""",
          "sessions.changed" to
            """{"sessionKey":"$sessionKey","agentId":"main","phase":"message","session":{"key":"$sessionKey","sessionId":"session-voice","agentId":"main"}}""",
          "sessions.changed" to """{"sessionKey":"$sessionKey","agentId":"main","phase":"message"}""",
          "chat" to chatTerminalPayload(sessionKey, "external-run", seq = 1, assistantText = "second answer"),
        )
      for ((event, payload) in events) {
        val gateway = ScriptedGateway(json)
        gateway.respondWith("chat.history", historyResponse("session-voice", initial))
        val controller = newController(gateway)
        controller.load(sessionKey)
        runCurrent()
        assertEquals(initial.map { it.role to it.text }, transcript(controller))
        val initialIds = controller.messages.value.map { it.id }

        gateway.respondWith("chat.history", historyResponse("session-voice", updated))
        controller.handleGatewayEvent(event, payload)
        runCurrent()

        assertEquals("$event must refresh the selected transcript", updated.map { it.role to it.text }, transcript(controller))
        assertEquals(
          initialIds,
          controller.messages.value
            .take(initial.size)
            .map { it.id },
        )
        assertNull(controller.errorText.value)
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun transcriptInvalidationSurvivesRepeatedWorkerOverloadWithoutAnotherEvent() =
    runTest {
      val gateway = ScriptedGateway(json)
      val controller = loadController(gateway)
      var reads = 0
      val updated = listOf(ReplayHistoryMessage("assistant", "committed elsewhere", 1_000))
      gateway.respond("chat.history") {
        reads += 1
        if (reads <= 2) {
          throw GatewayRequestRejected(
            ErrorShape(
              "UNAVAILABLE",
              "session history is busy; retry shortly",
              GatewayErrorDetails(null, false, null, retryable = true),
            ),
          )
        }
        historyResponse("session-1", updated)
      }
      controller.handleGatewayEvent("sessions.changed", """{"sessionKey":"main","agentId":"main","phase":"message"}""")
      runCurrent()
      assertEquals(1, reads)
      advanceTimeBy(750)
      runCurrent()
      assertEquals(2, reads)
      advanceTimeBy(750)
      runCurrent()
      assertEquals(updated.map { it.role to it.text }, transcript(controller))
      assertEquals(3, reads)
      advanceTimeBy(5_000)
      runCurrent()
      assertEquals("Successful history retires the refresh obligation", 3, reads)
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun transcriptOverloadRefreshDoesNotFollowTheUserToAnotherSession() =
    runTest {
      val gateway = ScriptedGateway(json)
      val controller = loadController(gateway)
      var refusedReads = 0
      gateway.respond("chat.history") {
        refusedReads += 1
        throw GatewayRequestRejected(
          ErrorShape("UNAVAILABLE", "busy", GatewayErrorDetails(null, false, null, retryable = true)),
        )
      }
      controller.handleGatewayEvent("sessions.changed", """{"sessionKey":"main","agentId":"main","phase":"message"}""")
      runCurrent()
      assertEquals(1, refusedReads)
      var newSessionReads = 0
      gateway.respond("chat.history") {
        newSessionReads += 1
        historyResponse("other-session", emptyList())
      }
      controller.load("agent:main:other")
      runCurrent()
      val readsAfterSwitch = newSessionReads
      advanceTimeBy(5_000)
      runCurrent()
      assertEquals(readsAfterSwitch, newSessionReads)
      assertEquals(emptyList<Pair<String, String?>>(), transcript(controller))
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun durableMessagesRefreshHistoryWithoutTakingOverLocalRun() =
    runTest {
      val gateway = ScriptedGateway(json)
      val initial = listOf(ReplayHistoryMessage("assistant", "earlier reply", 1_000))
      gateway.respondWith("chat.history", historyResponse("session-global", initial))
      gateway.respondChatSend(status = "started")
      val controller = newController(gateway)
      try {
        controller.load("global")
        runCurrent()

        assertTrue(controller.sendMessageAwaitAcceptance("local question", "off", emptyList()))
        val runId = requireNotNull(gateway.lastRunId)
        val optimisticId =
          controller.messages.value
            .last()
            .id
        controller.handleGatewayEvent("chat", chatDeltaPayload("global", runId, 1, "working", "working"))
        controller.handleGatewayEvent(
          "agent",
          """{"sessionKey":"global","runId":"$runId","stream":"tool","data":{"phase":"start","name":"exec","toolCallId":"local-tool"}}""",
        )
        val pendingTools = controller.pendingToolCalls.value
        assertEquals(1, pendingTools.size)
        val updated = initial + ReplayHistoryMessage("assistant", "second answer", 2_000, entryId = "voice-4")
        gateway.respondWith("chat.history", historyResponse("session-global", updated, inFlightRun = runId to "stale history text"))
        val historyRequests = gateway.callCount("chat.history")

        controller.handleGatewayEvent("session.message", sessionMessagePayload("global", agentId = "other"))
        controller.handleGatewayEvent("session.message", sessionMessagePayload("agent:main:other"))
        runCurrent()
        assertEquals(historyRequests, gateway.callCount("chat.history"))

        controller.handleGatewayEvent("session.message", sessionMessagePayload("global"))
        runCurrent()
        advanceTimeBy(750)
        runCurrent()

        assertEquals(updated.map { it.role to it.text } + ("user" to "local question"), transcript(controller))
        assertEquals(historyRequests + 1, gateway.callCount("chat.history"))
        assertEquals(
          optimisticId,
          controller.messages.value
            .last()
            .id,
        )
        assertEquals("working", controller.streamingAssistant.value?.text)
        assertEquals(pendingTools, controller.pendingToolCalls.value)
        assertEquals(1, controller.pendingRunCount.value)
        assertEquals("global", controller.sessionKey.value)
        assertNull(controller.errorText.value)
      } finally {
        controller.onDisconnected("test cleanup")
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun markdownFixtureStreamsByteIdenticalAndConvergesLosslessly() =
    runTest {
      val fixture =
        checkNotNull(javaClass.getResourceAsStream("/chat/markdown_stream_fixture.md")) {
          "missing markdown stream fixture resource"
        }.readBytes().toString(Charsets.UTF_8)
      val fixtureBytes = fixture.toByteArray(Charsets.UTF_8)

      val gateway = ScriptedGateway(json)
      gateway.respondChatSend(status = "started")
      val controller = loadController(gateway)

      assertTrue(controller.sendMessageAwaitAcceptance("render markdown shapes", "off", emptyList()))
      val runId = requireNotNull(gateway.lastRunId)

      // Odd chunk size on purpose so boundaries fall inside words, escapes, and emoji.
      val chunks = chunkPreservingCodePoints(fixture, chunkSize = 47)
      assertTrue("fixture should stream in many chunks", chunks.size > 10)
      var accumulated = ""
      for ((index, chunk) in chunks.withIndex()) {
        accumulated += chunk
        controller.handleGatewayEvent(
          "chat",
          chatDeltaPayload("main", runId, index + 1, chunk, accumulated),
        )
        assertEquals(accumulated, controller.streamingAssistant.value?.text)
      }

      val streamed = requireNotNull(controller.streamingAssistant.value?.text)
      assertArrayEquals(fixtureBytes, streamed.toByteArray(Charsets.UTF_8))

      gateway.respondWith(
        "chat.history",
        historyResponse(
          sessionId = "session-md",
          messages =
            listOf(
              ReplayHistoryMessage("user", "render markdown shapes", 1_000, idempotencyKey = "$runId:user"),
              ReplayHistoryMessage("assistant", fixture, 2_000),
            ),
        ),
      )
      controller.handleGatewayEvent(
        "chat",
        chatTerminalPayload("main", runId, seq = chunks.size + 1, assistantText = fixture),
      )
      advanceUntilIdle()

      val confirmed =
        controller.messages.value
          .single { it.role == "assistant" }
          .content
          .single { it.type == "text" }
          .text
      assertArrayEquals(fixtureBytes, requireNotNull(confirmed).toByteArray(Charsets.UTF_8))
      assertNull(controller.streamingAssistant.value?.text)
      assertEquals(0, controller.pendingRunCount.value)
    }
}
