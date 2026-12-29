package ai.openclaw.app.chat

import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayErrorDetails
import ai.openclaw.app.gateway.GatewayRequestOutcomeUnknown
import ai.openclaw.app.gateway.GatewayRequestRejected
import ai.openclaw.app.ui.chat.ChatTimelineItem
import ai.openclaw.app.ui.chat.CompletedToolResultPresentation
import ai.openclaw.app.ui.chat.EmptyChatState
import ai.openclaw.app.ui.chat.buildTimeline
import ai.openclaw.app.ui.chat.completedCommandText
import ai.openclaw.app.ui.chat.completedToolResultPresentation
import ai.openclaw.app.ui.chat.emptyChatState
import ai.openclaw.app.ui.chat.hasFailedOutcome
import ai.openclaw.app.ui.chat.prepareChatHistory
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.first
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

    fun text(id: String) {
      controller.handleGatewayEvent("chat", chatDeltaPayload(owner.sessionKey, id, 1, null, "Original output"))
    }

    fun tool(
      id: String,
      callId: String,
      phase: String = "start",
      event: String = "agent",
    ) {
      controller.handleGatewayEvent(
        event,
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
    ) {
      if (kind.startsWith("chat-")) {
        controller.handleGatewayEvent("chat", chatTerminalPayload(owner.sessionKey, id, 2, state = kind.removePrefix("chat-")))
        return
      }
      val event = if (kind == "session-end") "sessions.changed" else "agent"
      controller.handleGatewayEvent(
        event,
        buildJsonObject {
          put("sessionKey", JsonPrimitive(owner.sessionKey))
          put("agentId", JsonPrimitive(owner.agentId))
          put("runId", JsonPrimitive(id))
          put("seq", JsonPrimitive(2))
          if (kind == "session-end") {
            put("phase", JsonPrimitive("end"))
            put(
              "session",
              buildJsonObject {
                put("key", JsonPrimitive(owner.sessionKey))
                put("agentId", JsonPrimitive(owner.agentId))
                put("hasActiveRun", JsonPrimitive(true))
                put("activeRunIds", JsonArray(listOf(JsonPrimitive(if (id == "z-original") "a-followup" else "z-original"))))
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
  private suspend fun TestScope.withPendingRunReplay(block: suspend PendingRunReplay.() -> Unit) {
    val gateway = ScriptedGateway(json)
    gateway.respondWith("chat.history", historyResponse("session-concurrent", emptyList()))
    gateway.respondWith("chat.abort", "{}")
    gateway.respondChatSend("started")
    val controller = backgroundScope.createChatController(requestGateway = gateway::request)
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
          terminal("a-followup", kind)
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
          terminal("z-original", kind)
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
  fun delayedLegacyResultCannotRecreateATerminalRunsTool() =
    runTest {
      for (kind in listOf("lifecycle-end", "session-end")) {
        withPendingRunReplay {
          assertTrue(send("z-original"))
          tool("z-original", "late-call")
          assertEquals(1, controller.toolActivities.value.size)
          terminal("z-original", kind)
          assertTrue(controller.toolActivities.value.isEmpty())
          for (event in listOf("agent", "session.tool")) {
            tool("z-original", "late-call", "result", event)
            assertTrue("$kind: $event", controller.toolActivities.value.isEmpty())
          }
        }
      }
    }

  @Test
  fun lateResultCanFillOnlyItsConfirmedRetiredReceipt() =
    runTest {
      val controller = loadSubscribedController()
      controller.handleGatewayEvent("sessions.changed", remoteActive)
      controller.attachedFrame("tool", """{"phase":"start","name":"exec","toolCallId":"call","args":{"command":"check report"}}""")
      controller.attachedFrame("lifecycle", """{"phase":"end"}""")
      controller.attachedFrame("tool", """{"phase":"result","name":"exec","toolCallId":"unknown","result":"unrelated"}""")
      controller.attachedFrame("tool", """{"phase":"result","name":"exec","toolCallId":"call","result":"foreign"}""", "other-session")
      assertNull(controller.attachedRows().single().result)
      controller.handleGatewayEvent("session.tool", remoteResult)
      controller.attachedFrame("tool", """{"phase":"result","name":"exec","toolCallId":"call","result":"duplicate"}""")
      val row = controller.attachedRows().single()
      assertEquals("check report", completedCommandText(row))
      assertEquals("refused", row.result)
      assertEquals("Failed", completedToolResultPresentation(row).outcome)
      assertTrue(controller.toolActivities.value.isEmpty())
      assertTrue(controller.pendingToolCalls.value.isEmpty())
      assertEquals(0, controller.selectedActiveRunPresentation.value.count)
    }

  @Test
  fun remoteCompletionBeforeTheFirstToolFrameKeepsOnlyTheOngoingRun() =
    runTest {
      withPendingRunReplay {
        assertTrue(send("local"))
        controller.handleGatewayEvent("sessions.changed", """{"session":{"key":"${owner.sessionKey}","agentId":"main","activeRunIds":["remote","other"],"hasActiveRun":true}}""")
        terminal("remote", "chat-final")
        tool("remote", "shared", "result", "session.tool")
        tool("other", "shared", "result", "session.tool")
        assertEquals(listOf("other"), controller.toolActivities.value.map { it.runId })
        assertEquals(1, controller.pendingRunCount.value)
      }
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
  fun runlessResultCannotFinishTheLocalCallWhileAnotherClientIsActive() = assertRunlessToolOwnership(retireRemote = false)

  @Test
  fun runlessResultSettlesItsOriginalRowAfterTheAttachedRunEnds() = assertRunlessToolOwnership(retireRemote = true)

  @Test
  fun attachedCallWithoutItsPromptStaysAtTheTurnWhereItArrived() = assertAttachedTurn(finished = false)

  @Test
  fun finishedAttachedCallKeepsItsVisibleOriginalTurn() = assertAttachedTurn(finished = true)

  private fun assertAttachedTurn(finished: Boolean) =
    runTest {
      withPendingRunReplay {
        assertTrue(send("original"))
        controller.handleGatewayEvent("sessions.changed", """{"session":{"key":"${owner.sessionKey}","agentId":"main","activeRunIds":["remote"],"hasActiveRun":true}}""")
        val payload = json.parseToJsonElement(remoteResult).jsonObject + ("sessionKey" to JsonPrimitive(owner.sessionKey))
        controller.handleGatewayEvent("session.tool", JsonObject(payload).toString())
        if (finished) {
          terminal("remote", "lifecycle-end")
          assertTrue(controller.toolActivities.value.isEmpty())
        }
        assertTrue(send("newer"))
        val visible = controller.selectedActiveRunPresentation.value
        val groups =
          prepareChatHistory(controller.messages.value, owner.sessionKey, owner.sessionKey)
            .buildTimeline(visible.count, visible.tools?.calls.orEmpty(), null)
            .items
            .filterIsInstance<ChatTimelineItem.ToolActivity>()
        val group = groups.single()
        assertEquals("original:user", group.toolScope)
        assertEquals(
          "refused",
          group.tools
            .single()
            .activity.result,
        )
      }
    }

  @Test
  fun finishedToolRemainsWithItsVisiblePromptAcrossFollowups() =
    runTest {
      withPendingRunReplay {
        assertTrue(send("original"))
        controller.handleGatewayEvent(
          "session.tool",
          """{"sessionKey":"${owner.sessionKey}","runId":"original","stream":"tool","data":{"phase":"result","name":"exec","toolCallId":"check","args":{"command":"check report"},"isError":true,"result":"report unavailable"}}""",
        )
        terminal("original", "lifecycle-end")
        assertTrue(controller.toolActivities.value.isEmpty())
        assertTrue(send("newer"))
        val visible = controller.selectedActiveRunPresentation.value
        val rows = prepareChatHistory(controller.messages.value, owner.sessionKey, owner.sessionKey).buildTimeline(visible.count, visible.tools?.calls.orEmpty(), null).items
        val group = rows.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
        assertEquals("original:user", group.toolScope)
        val tool = group.tools.single().activity
        assertEquals("check report", completedCommandText(tool))
        assertEquals("report unavailable", completedToolResultPresentation(tool).output)
        assertEquals("Failed", completedToolResultPresentation(tool).outcome)
        assertTrue(controller.pendingToolCalls.value.isEmpty())
      }
    }

  @Test
  fun commandStartedDuringAnOptimisticFollowupStaysAboveItWhenOnlyTheResultIsLoaded() =
    runTest {
      withPendingRunReplay {
        assertTrue(send("original"))
        gateway.respond("chat.send") {
          controller.handleGatewayEvent(
            "agent",
            """{"sessionKey":"${owner.sessionKey}","runId":"original","stream":"tool","data":{"name":"exec","toolCallId":"check","phase":"start","args":{"command":"cat draft.txt"}}}""",
          )
          sendAck("next", "started")
        }
        assertTrue(send("next"))
        val prompts = controller.messages.value
        val followup = prompts.single { it.runId == "next" }

        fun rows(messages: List<ChatMessage>): List<ChatTimelineItem> {
          val visible = controller.selectedActiveRunPresentation.value
          return prepareChatHistory(messages, owner.sessionKey, owner.sessionKey)
            .buildTimeline(visible.count, visible.tools?.calls.orEmpty(), null)
            .items
        }

        val live = rows(prompts).filterIsInstance<ChatTimelineItem.ToolActivity>().single()
        assertEquals("original:user", live.toolScope)
        terminal("original", "lifecycle-end")
        val receipt = ChatMessageContent(type = "toolResult", toolActivity = ChatToolActivity("check", "exec", null, "draft missing", true))
        val saved = ChatMessage("saved", "toolresult", listOf(receipt), 3, runId = "original")
        val page = rows(listOf(saved, followup))
        val group = page.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
        val question = page.filterIsInstance<ChatTimelineItem.Message>().single()
        assertEquals("root", group.toolScope)
        assertTrue(page.indexOf(group) > page.indexOf(question))
        assertEquals(live.disclosureKey, group.disclosureKey)
        val command = group.tools.single().activity
        assertEquals("cat draft.txt", completedCommandText(command))
        assertEquals("draft missing", command.result)
        assertEquals("Failed", completedToolResultPresentation(command).outcome)
      }
    }

  @Test
  fun advertisedObserverKeepsSavedResultAboveUnrelatedSend() = assertObservedReceiptPosition(staged = false)

  @Test
  fun stagedObserverKeepsSavedResultAboveUnrelatedSend() = assertObservedReceiptPosition(staged = true)

  private fun assertObservedReceiptPosition(staged: Boolean) =
    runTest {
      withPendingRunReplay {
        fun advertise() {
          controller.handleGatewayEvent("sessions.changed", """{"session":{"key":"${owner.sessionKey}","agentId":"main","activeRunIds":["remote"],"hasActiveRun":true}}""")
        }
        if (!staged) advertise()
        gateway.respond("chat.send") {
          controller.handleGatewayEvent(
            "session.tool",
            """{"sessionKey":"${owner.sessionKey}","runId":"remote","stream":"tool","data":{"name":"exec","toolCallId":"call","phase":"start","args":{"command":"check report"}}}""",
          )
          if (staged) advertise()
          sendAck("next", "started")
        }
        assertTrue(send("next"))
        val followup = controller.messages.value.single()
        assertEquals("next", followup.runId)
        terminal("remote", "lifecycle-end")
        val visible = controller.selectedActiveRunPresentation.value
        val receipt = ChatMessageContent(type = "toolResult", toolActivity = ChatToolActivity("call", "exec", null, "report missing", true))
        val saved = ChatMessage("saved", "toolresult", listOf(receipt), 3, runId = "remote")
        val rows =
          prepareChatHistory(listOf(saved, followup), owner.sessionKey, owner.sessionKey)
            .buildTimeline(visible.count, visible.tools?.calls.orEmpty(), null)
            .items
        val group = rows.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
        val question = rows.filterIsInstance<ChatTimelineItem.Message>().single()
        val command = group.tools.single().activity
        assertEquals("check report", completedCommandText(command))
        assertEquals("report missing", command.result)
        assertEquals("Failed", completedToolResultPresentation(command).outcome)
        assertEquals("root", group.toolScope)
        assertTrue(rows.indexOf(group) > rows.indexOf(question))
      }
    }

  @Test
  fun attachedResultBeforeAnyPromptStaysAboveTheFirstUnrelatedSend() = assertFirstUnrelatedSend(finished = false)

  @Test
  fun finishedAttachedResultStaysAboveTheFirstUnrelatedSend() = assertFirstUnrelatedSend(finished = true)

  private fun assertFirstUnrelatedSend(finished: Boolean) =
    runTest {
      withPendingRunReplay {
        controller.handleGatewayEvent("sessions.changed", """{"session":{"key":"${owner.sessionKey}","agentId":"main","hasActiveRun":true,"activeRunIds":["remote"]}}""")
        val payload = json.parseToJsonElement(remoteResult).jsonObject + ("sessionKey" to JsonPrimitive(owner.sessionKey))
        controller.handleGatewayEvent("session.tool", JsonObject(payload).toString())
        assertEquals("refused", controller.attachedRows().single().result)
        if (finished) {
          terminal("remote", "lifecycle-end")
          assertTrue(controller.toolActivities.value.isEmpty())
        }
        assertTrue(send("newer"))
        val visible = controller.selectedActiveRunPresentation.value

        fun rows(messages: List<ChatMessage>) =
          prepareChatHistory(messages, owner.sessionKey, owner.sessionKey)
            .buildTimeline(visible.count, visible.tools?.calls.orEmpty(), null)
            .items

        val prompt = controller.messages.value.single()
        val receipt = ChatMessageContent(type = "toolResult", toolActivity = ChatToolActivity("call", "tool", null, null, false))
        val result = ChatMessage("saved", "toolresult", listOf(receipt), 3, runId = "remote")
        for (saved in listOf(false, true)) {
          val frame = rows(if (saved) listOf(prompt, result) else listOf(prompt))
          val question = frame.filterIsInstance<ChatTimelineItem.Message>().single()
          val group = frame.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
          val tool = group.tools.single().activity
          assertTrue(frame.indexOf(group) > frame.indexOf(question))
          assertEquals("check report", completedCommandText(tool))
          assertEquals(if (saved) null else "refused", tool.result)
          assertEquals(!saved, tool.isError)
        }
        val unowned = rows(listOf(prompt, result.copy(runId = null))).filterIsInstance<ChatTimelineItem.ToolActivity>().single()
        assertEquals(
          "refused",
          unowned.tools
            .single()
            .activity.result,
        )
        val original = prompt.copy(id = "original", idempotencyKey = "original:user", runId = "remote")
        val confirmed = rows(listOf(original, prompt, result)).filterIsInstance<ChatTimelineItem.ToolActivity>().single()
        assertEquals("original:user", confirmed.toolScope)
        val reset = rows(listOf(prompt.copy(turnBoundary = true)))
        assertTrue(reset.none { it is ChatTimelineItem.ToolActivity })
      }
    }

  @Test
  fun legacyCallIdCanStartFreshOnTheNextPrompt() = assertRunlessToolOwnership(retireRemote = true, nextPrompt = true)

  private fun assertRunlessToolOwnership(
    retireRemote: Boolean,
    nextPrompt: Boolean = false,
  ) = runTest {
    withPendingRunReplay {
      assertTrue(send("local"))
      tool("local", "shared")
      controller.handleGatewayEvent("sessions.changed", """{"session":{"key":"${owner.sessionKey}","agentId":"main","activeRunIds":["remote"],"hasActiveRun":true}}""")
      assertEquals(2, controller.selectedActiveRunPresentation.value.count)
      val local = controller.pendingToolCalls.value.single()
      controller.handleGatewayEvent("agent", """{"stream":"tool","data":{"phase":"result","name":"edit","toolCallId":"shared","result":"unattributed"}}""")
      assertEquals(listOf(local), controller.toolActivities.value)
      controller.handleGatewayEvent("agent", """{"stream":"tool","data":{"phase":"start","name":"edit","toolCallId":"other"}}""")
      assertNull(
        controller.pendingToolCalls.value
          .single { it.toolCallId == "other" }
          .runId,
      )
      if (retireRemote) {
        controller.handleGatewayEvent("sessions.changed", """{"session":{"key":"${owner.sessionKey}","agentId":"main","activeRunIds":["local"],"hasActiveRun":true}}""")
        assertEquals(1, controller.selectedActiveRunPresentation.value.count)
      }
      controller.handleGatewayEvent("agent", """{"stream":"tool","data":{"phase":"result","name":"edit","toolCallId":"other","result":"finished"}}""")
      assertEquals(listOf(local), controller.pendingToolCalls.value)
      val completed = controller.toolActivities.value.single { it.toolCallId == "other" }
      assertNull(completed.runId)
      assertEquals("finished", completed.result)
      if (nextPrompt) {
        assertTrue(send("next"))
        assertFalse(controller.toolActivities.value.any { it.result == "finished" })
        controller.handleGatewayEvent("agent", """{"stream":"tool","data":{"phase":"start","name":"read","toolCallId":"other"}}""")
        val fresh = controller.pendingToolCalls.value.single { it.toolCallId == "other" }
        assertEquals("read", fresh.name)
        assertNull(fresh.result)
      }
    }
  }

  @Test
  fun unidentifiedToolResultOnlySettlesAnExistingLegacyCall() =
    runTest {
      val start = """{"stream":"tool","data":{"phase":"start","name":"exec","toolCallId":"legacy"}}"""
      val result = """{"stream":"tool","data":{"phase":"result","name":"exec","toolCallId":"legacy","result":"finished"}}"""
      for (pending in listOf(false, true)) {
        withPendingRunReplay {
          if (pending) assertTrue(send("local"))
          controller.handleGatewayEvent("agent", result)
          assertTrue(controller.toolActivities.value.isEmpty())

          controller.handleGatewayEvent("agent", start)
          val started = controller.pendingToolCalls.value.single()
          controller.handleGatewayEvent("agent", result)
          assertTrue(controller.pendingToolCalls.value.isEmpty())
          assertEquals(started.copy(isComplete = true, result = "finished"), controller.toolActivities.value.single())
        }
      }
    }

  private fun TestScope.loadSubscribedController(): ChatController {
    val gateway = ScriptedGateway(json)
    gateway.respondWith("sessions.messages.subscribe", "{}")
    val controller = loadController(gateway)
    val subscription = gateway.calls.single { it.method == "sessions.messages.subscribe" }
    assertEquals(JsonPrimitive("main"), json.parseToJsonElement(requireNotNull(subscription.paramsJson)).jsonObject["key"])
    return controller
  }

  private val remoteActive = """{"reason":"patch","session":{"key":"main","agentId":"main","hasActiveRun":true,"activeRunIds":["remote"]}}"""
  private val remoteResult = """{"sessionKey":"main","agentId":"main","runId":"remote","stream":"tool","data":{"phase":"result","name":"exec","toolCallId":"call","args":{"command":"check report"},"isError":true,"result":"refused"}}"""

  private fun assertRemoteResult(controller: ChatController) {
    assertEquals("remote", controller.selectedActiveRunPresentation.value.runId)
    assertEquals(1, controller.toolActivities.value.size)
    val tool = controller.toolActivities.value.single()
    assertEquals("remote", tool.runId)
    assertEquals(JsonPrimitive("check report"), tool.args?.get("command"))
    assertEquals("refused", tool.result)
    assertEquals(true, tool.isError)
    assertTrue(tool.isComplete)
    assertEquals(0, controller.pendingRunCount.value)
    assertTrue(controller.pendingToolCalls.value.isEmpty())
  }

  private fun ChatController.attachedFrame(
    stream: String,
    data: String,
    sessionId: String = "session-1",
  ) {
    handleGatewayEvent("agent", """{"sessionKey":"main","agentId":"main","sessionId":"$sessionId","runId":"remote","stream":"$stream","data":$data}""")
  }

  private fun ChatController.attachedRows(): List<ChatToolActivity> {
    val visible = selectedActiveRunPresentation.value
    return prepareChatHistory(messages.value, "main", "main")
      .buildTimeline(visible.count, visible.tools?.calls.orEmpty(), null)
      .items
      .filterIsInstance<ChatTimelineItem.ToolActivity>()
      .flatMap { group -> group.tools.map { it.activity } }
  }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun restoredCommandUsesCumulativeOutputWithoutReopeningFinishedOrHiddenCalls() =
    runTest {
      val gateway = ScriptedGateway(json)
      val between =
        (1..33).joinToString(",") { index ->
          """{"sessionKey":"main","runId":"remote","stream":"item","data":{"kind":"tool","itemId":"tool:other-$index","toolCallId":"other-$index","name":"read","phase":"end","status":"completed","title":"Read"}}"""
        }
      val snapshot =
        """{
          "sessionId":"session-1","messages":[],"sessionInfo":{"key":"main","sessionId":"session-1","hasActiveRun":true},
          "inFlightRun":{"runId":"remote","text":"","events":[
            {"sessionKey":"main","runId":"remote","stream":"tool","ts":1,"data":{"phase":"start","toolCallId":"saved","name":"bash","args":{"command":"check draft"}}},
            $between,
            {"sessionKey":"main","runId":"remote","stream":"tool","ts":2,"data":{"phase":"update","toolCallId":"saved","name":"bash","outputOnly":true,"partialResult":{"text":"First line"}}},
            {"sessionKey":"main","runId":"remote","stream":"tool","ts":3,"data":{"phase":"start","toolCallId":"done","name":"exec","args":{"command":"finish"}}},
            {"sessionKey":"main","runId":"remote","stream":"tool","ts":4,"data":{"phase":"result","toolCallId":"done","name":"exec","result":"done"}},
            {"sessionKey":"main","runId":"remote","stream":"tool","ts":5,"data":{"phase":"start","toolCallId":"hidden","name":"exec","display":false,"args":{"command":"hidden"}}},
            {"sessionKey":"other","runId":"remote","stream":"tool","ts":6,"data":{"phase":"start","toolCallId":"other","name":"exec","args":{"command":"unrelated"}}}
          ]}
        }"""
      gateway.respondWith("chat.history", snapshot)
      val controller = backgroundScope.createChatController(requestGateway = gateway::request)
      controller.load("main")
      runCurrent()
      assertEquals(listOf("First line"), controller.attachedRows().map { it.result })
      val start = controller.pendingToolCalls.value.single()
      assertEquals("check draft", completedCommandText(controller.attachedRows().single()))
      controller.attachedFrame("tool", """{"phase":"update","name":"bash","toolCallId":"saved","outputOnly":true,"hideFromChannelProgress":true,"partialResult":{"text":"Both lines"}}""")
      controller.refresh()
      runCurrent()
      assertEquals("Both lines", controller.attachedRows().single().result)
      assertEquals(
        start.presentationId,
        controller.pendingToolCalls.value
          .single()
          .presentationId,
      )
      assertTrue(controller.localPendingToolCalls.first().isEmpty())
    }

  private fun runningDraftHistory(ending: String = ""): String =
    """{
      "sessionId":"session-1","messages":[],"sessionInfo":{"key":"main","sessionId":"session-1","hasActiveRun":true},
      "inFlightRun":{"runId":"remote","text":"","events":[
        {"sessionKey":"main","runId":"remote","stream":"tool","ts":1,"data":{"phase":"start","toolCallId":"call","name":"exec","args":{"command":"check draft"}}},
        {"sessionKey":"main","runId":"remote","stream":"tool","ts":2,"data":{"phase":"update","toolCallId":"call","name":"exec","partialResult":{"text":"Draft checked"}}}
        $ending
      ]}
    }"""

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun replayedDispatcherShowsOneRunningChildAndKeepsIndependentCommands() =
    runTest {
      for (prepared in listOf(false, true)) {
        val gateway = ScriptedGateway(json)
        val history = CompletableDeferred<String>()
        gateway.respond("chat.history") { history.await() }
        val controller = backgroundScope.createChatController(requestGateway = gateway::request)
        controller.load("main")
        runCurrent()
        if (prepared) controller.attachedFrame("item", """{"kind":"tool","itemId":"tool:child","toolCallId":"child","name":"exec","phase":"start","title":"Exec","status":"running"}""")
        history.complete(
          """{
            "sessionId":"session-1","messages":[],"sessionInfo":{"key":"main","sessionId":"session-1","hasActiveRun":true},
            "inFlightRun":{"runId":"remote","text":"","events":[
              {"sessionKey":"main","runId":"remote","stream":"tool","ts":1,"data":{"phase":"start","toolCallId":"outer","name":"dispatch_action","args":{"id":"openclaw:core:exec","args":{"command":"check draft"}}}},
              {"sessionKey":"main","runId":"remote","stream":"tool","ts":2,"data":{"phase":"start","toolCallId":"child","parentToolCallId":"outer","name":"exec","args":{"command":"check draft"}}},
              {"sessionKey":"main","runId":"remote","stream":"tool","ts":3,"data":{"phase":"start","toolCallId":"other","name":"exec","args":{"command":"check draft"}}},
              {"sessionKey":"main","runId":"remote","stream":"tool","ts":4,"data":{"phase":"update","toolCallId":"outer","name":"dispatch_action","partialResult":{"text":"Draft checked"}}}
            ]}
          }""",
        )
        runCurrent()
        val rows = controller.attachedRows()
        assertEquals(listOf("child", "other"), rows.map { it.toolCallId })
        assertEquals(listOf("Draft checked", null), rows.map { it.result })
        controller.attachedFrame("tool", """{"phase":"update","toolCallId":"outer","name":"dispatch_action","partialResult":{"text":"Report ready"}}""")
        assertEquals(listOf("Report ready", null), controller.attachedRows().map { it.result })
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun terminalDuringRefreshCanFillOnlyTheMatchingVisibleCommand() =
    runTest {
      for (answer in listOf(null, "Newer result", "")) {
        val gateway = ScriptedGateway(json)
        gateway.respondWith("chat.history", runningDraftHistory())
        val controller = backgroundScope.createChatController(requestGateway = gateway::request)
        controller.load("main")
        runCurrent()
        assertEquals("Draft checked", controller.attachedRows().single().result)
        val refresh = CompletableDeferred<String>()
        gateway.respond("chat.history") { refresh.await() }
        controller.refresh()
        runCurrent()
        assertEquals(2, gateway.callCount("chat.history"))
        if (answer != null) controller.attachedFrame("tool", """{"phase":"result","name":"exec","toolCallId":"call","result":{"text":"$answer"}}""")
        controller.attachedFrame("lifecycle", """{"phase":"end"}""")
        assertTrue(controller.pendingToolCalls.value.isEmpty())
        refresh.complete(
          runningDraftHistory(
            """,
              {"sessionKey":"main","runId":"remote","stream":"tool","ts":3,"data":{"phase":"result","toolCallId":"call","name":"exec","isError":true,"result":{"text":"Report missing"}}},
              {"sessionKey":"main","runId":"remote","stream":"tool","ts":4,"data":{"phase":"result","toolCallId":"unknown","name":"exec","isError":true,"result":{"text":"Unrelated"}}}
            """,
          ),
        )
        runCurrent()
        val row = controller.attachedRows().single()
        assertEquals("call", row.toolCallId)
        assertEquals(if (answer == null) "Report missing" else answer.ifEmpty { null }, row.result)
        assertEquals(if (answer == null) "Failed" else null, completedToolResultPresentation(row).outcome)
        assertTrue(controller.toolActivities.value.isEmpty())
        assertEquals(0, controller.pendingRunCount.value)
        assertNull(controller.selectedActiveRunPresentation.value.runId)
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun preparedCommandCanRecoverItsOnlyPreviewWithOrWithoutLiveArguments() =
    runTest {
      for (started in listOf(false, true)) {
        val gateway = ScriptedGateway(json)
        val history = CompletableDeferred<String>()
        gateway.respond("chat.history") { history.await() }
        val controller = backgroundScope.createChatController(requestGateway = gateway::request)
        controller.load("main")
        runCurrent()
        if (started) controller.attachedFrame("tool", """{"phase":"start","name":"exec","toolCallId":"call","args":{"command":"check draft --verbose"}}""")
        controller.attachedFrame("item", """{"kind":"tool","itemId":"tool:call","toolCallId":"call","name":"exec","title":"Exec","phase":"update","status":"running","commandBearing":true}""")
        assertTrue(controller.attachedRows().isEmpty())
        history.complete(runningDraftHistory())
        runCurrent()
        val row = controller.attachedRows().single()
        assertEquals("Draft checked", row.result)
        assertEquals(if (started) "check draft --verbose" else "check draft", completedCommandText(row))
        assertFalse(
          controller.pendingToolCalls.value
            .single()
            .isComplete,
        )
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun refreshedSnapshotCanSettleAnAlreadyVisibleCommandBeforeTheRunEnds() =
    runTest {
      val gateway = ScriptedGateway(json)
      gateway.respondWith("chat.history", runningDraftHistory())
      val controller = backgroundScope.createChatController(requestGateway = gateway::request)
      controller.load("main")
      runCurrent()
      val running = controller.pendingToolCalls.value.single()
      assertEquals("Draft checked", controller.attachedRows().single().result)
      gateway.respondWith(
        "chat.history",
        runningDraftHistory(
          """,
            {"sessionKey":"main","runId":"remote","stream":"tool","ts":3,"data":{"phase":"result","toolCallId":"call","name":"exec","isError":true,"result":{"content":[{"type":"text","text":"Report missing"}]}}},
            {"sessionKey":"main","runId":"remote","stream":"item","ts":4,"data":{"kind":"tool","itemId":"tool:call","toolCallId":"call","name":"exec","title":"Exec","phase":"end","status":"failed","commandBearing":true}}
          """,
        ),
      )
      controller.refresh()
      runCurrent()
      val row = controller.attachedRows().single()
      assertEquals("Report missing", row.result)
      assertEquals("Failed", completedToolResultPresentation(row).outcome)
      assertEquals("check draft", completedCommandText(row))
      assertEquals(1, controller.pendingRunCount.value)
      assertTrue(controller.pendingToolCalls.value.isEmpty())
      assertEquals(
        running.presentationId,
        controller.toolActivities.value
          .single()
          .presentationId,
      )
    }

  @OptIn(ExperimentalCoroutinesApi::class)
  private fun TestScope.joinFinishedDraft(
    messages: String = "[]",
    duringRead: (ChatController) -> Unit = {},
  ): ChatController {
    val gateway = ScriptedGateway(json)
    val history = CompletableDeferred<String>()
    gateway.respond("chat.history") { history.await() }
    val controller = backgroundScope.createChatController(requestGateway = gateway::request)
    controller.load("main")
    runCurrent()
    assertEquals(1, gateway.callCount("chat.history"))
    duringRead(controller)
    assertTrue(controller.attachedRows().isEmpty())
    val result =
      """,
        {"sessionKey":"main","runId":"remote","stream":"tool","ts":3,"data":{"phase":"result","toolCallId":"call","name":"exec","isError":true,"result":{"text":"Report missing"}}},
        {"sessionKey":"main","runId":"remote","stream":"item","ts":4,"data":{"kind":"tool","itemId":"tool:call","toolCallId":"call","name":"exec","title":"Exec","phase":"end","status":"failed","commandBearing":true}}
      """
    val page = json.parseToJsonElement(runningDraftHistory(result)).jsonObject
    history.complete(JsonObject(page + ("messages" to json.parseToJsonElement(messages))).toString())
    runCurrent()
    assertTrue(controller.pendingToolCalls.value.isEmpty())
    return controller
  }

  @Test
  fun savedInvocationAcceptsOnlyItsOwnRecoveredFailure() =
    runTest {
      for (run in listOf("remote", "other")) {
        val saved = """[{"role":"assistant","__openclaw":{"id":"invocation","runId":"$run"},"content":[{"type":"toolCall","id":"call","name":"exec","arguments":{"command":"check draft"}}]}]"""
        val row = joinFinishedDraft(saved).attachedRows().single()
        assertEquals(if (run == "remote") "Report missing" else null, row.result)
        assertEquals(if (run == "remote") "Failed" else null, completedToolResultPresentation(row).outcome)
      }
    }

  @Test
  fun preparedEndCanRecoverMissingOutputWithoutReplacingItsStatus() =
    runTest {
      val controller =
        joinFinishedDraft { chat ->
          chat.attachedFrame("item", """{"kind":"tool","itemId":"tool:call","toolCallId":"call","name":"exec","title":"Exec","phase":"end","status":"blocked","commandBearing":true}""")
        }
      val row = controller.attachedRows().single()
      assertEquals("Report missing", row.result)
      assertEquals("Blocked", completedToolResultPresentation(row).outcome)
      assertEquals("check draft", completedCommandText(row))
    }

  @Test
  fun finishedRunRecoversItsInputWithoutRestoringSupersededOrClearedOutput() =
    runTest {
      for (answer in listOf("Newer failure", "")) {
        val controller =
          joinFinishedDraft { chat ->
            chat.attachedFrame("tool", """{"phase":"result","name":"exec","toolCallId":"call","result":{"text":"$answer"}}""")
            chat.attachedFrame("item", """{"kind":"tool","itemId":"tool:call","toolCallId":"call","name":"exec","title":"Exec","phase":"end","status":"failed","commandBearing":true}""")
            chat.attachedFrame("lifecycle", """{"phase":"end"}""")
          }
        val row = controller.attachedRows().single()
        assertEquals("check draft", completedCommandText(row))
        assertEquals(answer.ifBlank { null }, row.result)
        assertEquals("Failed", completedToolResultPresentation(row).outcome)
        assertEquals(0, controller.pendingRunCount.value)
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun directSnapshotWithOmittedArgumentsStillShowsItsPreview() =
    runTest {
      for (name in listOf("bash", "exec")) {
        val gateway = ScriptedGateway(json)
        gateway.respondWith(
          "chat.history",
          """{
            "sessionId":"session-1","messages":[],"sessionInfo":{"key":"main","sessionId":"session-1","hasActiveRun":true},
            "inFlightRun":{"runId":"remote","text":"","events":[
              {"sessionKey":"main","runId":"remote","stream":"tool","ts":1,"data":{"phase":"start","name":"$name","toolCallId":"call"}},
              {"sessionKey":"main","runId":"remote","stream":"tool","ts":2,"data":{"phase":"update","name":"$name","toolCallId":"call","partialResult":{"text":"Draft checked"}}}
            ]}
          }""",
        )
        val controller = backgroundScope.createChatController(requestGateway = gateway::request)
        controller.load("main")
        runCurrent()
        val rows = controller.attachedRows()
        assertEquals(listOf("Draft checked"), rows.map { it.result })
        assertNull(completedCommandText(rows.single()))
        assertEquals("call", rows.single().toolCallId)
        assertEquals(name, rows.single().name)
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun aLoadedChatRefreshCannotAdoptAnUnadvertisedEndedRun() =
    runTest {
      val gateway = ScriptedGateway(json)
      gateway.respondWith("chat.history", historyResponse("session-1", emptyList()))
      val controller = backgroundScope.createChatController(requestGateway = gateway::request)
      controller.load("main")
      runCurrent()
      assertEquals("session-1", controller.sessionId.value)
      val refresh = CompletableDeferred<String>()
      gateway.respond("chat.history") { refresh.await() }
      controller.refresh()
      runCurrent()
      assertEquals(2, gateway.callCount("chat.history"))
      controller.attachedFrame("lifecycle", """{"phase":"end"}""")
      refresh.complete(runningDraftHistory())
      runCurrent()
      assertEquals(0, controller.pendingRunCount.value)
      assertNull(controller.selectedActiveRunPresentation.value.runId)
      assertTrue(controller.attachedRows().isEmpty())
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun abortDuringFirstHistoryReadCannotRestoreACommandWithoutAResult() =
    runTest {
      for (phase in listOf(null, "start", "update")) {
        val gateway = ScriptedGateway(json)
        val history = CompletableDeferred<String>()
        val refresh = CompletableDeferred<String>()
        var reads = 0
        gateway.respond("chat.history") { if (++reads == 1) history.await() else refresh.await() }
        val controller = backgroundScope.createChatController(requestGateway = gateway::request)
        controller.load("main")
        runCurrent()
        assertEquals(1, reads)
        if (phase != null) controller.attachedFrame("tool", """{"phase":"$phase","name":"exec","toolCallId":"call","partialResult":{"text":"Checking"}}""")
        controller.handleGatewayEvent("chat", chatTerminalPayload("main", "remote", 3, state = "aborted"))
        history.complete(runningDraftHistory())
        runCurrent()
        assertEquals(0, controller.pendingRunCount.value)
        assertNull(controller.selectedActiveRunPresentation.value.runId)
        assertTrue(controller.pendingToolCalls.value.isEmpty())
        assertTrue(controller.attachedRows().isEmpty())
        refresh.complete(historyResponse("session-1", emptyList()))
        runCurrent()
        assertTrue(controller.attachedRows().isEmpty())
      }
    }

  @Test
  fun overlappingHistoryRestoresOnlyTheMissingCommand() = assertOverlappingCommand(finished = false)

  @Test
  fun overlappingHistoryCannotRestartAnUnadvertisedFinishedCommand() = assertOverlappingCommand(finished = true)

  @OptIn(ExperimentalCoroutinesApi::class)
  private fun assertOverlappingCommand(finished: Boolean) =
    runTest {
      for (dispatched in listOf(false, true)) {
        val gateway = ScriptedGateway(json)
        val history = CompletableDeferred<String>()
        gateway.respondWith("sessions.messages.subscribe", "{}")
        gateway.respond("chat.history") { history.await() }
        val controller = backgroundScope.createChatController(requestGateway = gateway::request)
        controller.load("main")
        runCurrent()
        assertEquals(1, gateway.callCount("chat.history"))
        val name = if (dispatched) "dispatch_action" else "exec"
        val command = """{"command":"check draft --verbose"}"""
        val args = if (dispatched) """{"id":"openclaw:core:exec","args":$command}""" else command

        fun raw(data: String) = controller.handleGatewayEvent("session.tool", """{"sessionKey":"main","runId":"remote","stream":"tool","data":{"name":"$name","toolCallId":"call",$data}}""")

        fun item(
          phase: String,
          status: String,
        ) = controller.attachedFrame("item", """{"kind":"tool","itemId":"tool:call","toolCallId":"call","phase":"$phase","name":"exec","title":"Exec","commandBearing":true,"meta":"Check draft","status":"$status"}""")
        raw(""""phase":"update","partialResult":{"text":"New output"}""")
        item("update", "running")
        if (finished) {
          raw(""""phase":"result","result":{"content":[{"type":"text","text":"Draft missing"}]},"isError":true""")
          item("end", "failed")
          controller.attachedFrame("lifecycle", """{"phase":"end"}""")
        }
        assertTrue(controller.attachedRows().isEmpty())
        history.complete(
          """{
            "sessionId":"session-1","messages":[],"sessionInfo":{"key":"main","sessionId":"session-1","hasActiveRun":true},
            "inFlightRun":{"runId":"remote","text":"","events":[
              {"sessionKey":"main","runId":"remote","stream":"tool","ts":1,"data":{"phase":"start","name":"$name","toolCallId":"call","args":$args}},
              {"sessionKey":"main","runId":"remote","stream":"tool","ts":2,"data":{"phase":"update","name":"$name","toolCallId":"call","partialResult":{"text":"Old output"}}}
            ]}
          }""",
        )
        runCurrent()
        val row = controller.attachedRows().single()
        assertEquals(if (finished) "Draft missing" else "New output", row.result)
        assertEquals("check draft --verbose", completedCommandText(row))
        assertEquals(dispatched, row.dispatcher)
        assertEquals(if (finished) "Failed" else null, completedToolResultPresentation(row).outcome)
        assertEquals(finished, controller.pendingToolCalls.value.isEmpty())
        assertEquals(if (finished) 0 else 1, controller.pendingRunCount.value)
        if (!finished) {
          raw(""""phase":"update","partialResult":{"text":"Last line"}""")
          assertEquals("Last line", controller.attachedRows().single().result)
        }
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun aDifferentSnapshotCannotConfirmAnEndedCommand() =
    runTest {
      for ((sessionId, runId) in listOf("session-1" to "other", "replacement" to "remote")) {
        val gateway = ScriptedGateway(json)
        val history = CompletableDeferred<String>()
        gateway.respond("chat.history") { history.await() }
        val controller = backgroundScope.createChatController(requestGateway = gateway::request)
        controller.load("main")
        runCurrent()
        controller.attachedFrame("tool", """{"phase":"result","name":"exec","toolCallId":"call","result":"Draft missing","isError":true}""")
        controller.attachedFrame("lifecycle", """{"phase":"end"}""")
        history.complete(historyResponse(sessionId, emptyList(), inFlightRun = runId to "Other work"))
        runCurrent()
        assertEquals(runId, controller.selectedActiveRunPresentation.value.runId)
        assertTrue(controller.attachedRows().isEmpty())
      }
    }

  @Test
  fun workerDispatcherPreviewWaitsForThePreparedCommandWhenStartIsMissing() =
    runTest {
      val controller = loadSubscribedController()
      controller.handleGatewayEvent("sessions.changed", remoteActive)

      fun update(
        id: String,
        text: String,
      ) = controller.handleGatewayEvent("session.tool", """{"sessionKey":"main","runId":"remote","stream":"tool","data":{"phase":"update","toolCallId":"$id","name":"dispatch_action","partialResult":{"text":"$text"}}}""")
      update("outer", "Draft checked")
      assertTrue(controller.attachedRows().isEmpty())
      controller.attachedFrame("item", """{"kind":"tool","itemId":"tool:outer","toolCallId":"outer","phase":"update","name":"exec","commandBearing":true,"title":"Exec","status":"running"}""")
      assertEquals("Draft checked", controller.attachedRows().single().result)
      assertTrue(controller.attachedRows().single().dispatcher)
      update("outer", "Report ready")
      assertEquals("Report ready", controller.attachedRows().single().result)
      update("lookup", "Not a command")
      controller.attachedFrame("item", """{"kind":"tool","itemId":"tool:lookup","toolCallId":"lookup","phase":"update","name":"read","title":"Read","status":"running"}""")
      assertNull(controller.attachedRows().single { it.toolCallId == "lookup" }.result)
    }

  @Test
  fun successiveOutputOnlySnapshotsKeepTheSameVisibleCommand() =
    runTest {
      for (event in listOf("agent", "session.tool")) {
        val controller = loadSubscribedController()
        controller.handleGatewayEvent("sessions.changed", remoteActive)

        fun tool(data: String) = controller.handleGatewayEvent(event, """{"sessionKey":"main","runId":"remote","stream":"tool","data":$data}""")
        tool("""{"phase":"start","name":"bash","toolCallId":"call","args":{"command":"check report"}}""")
        val started = controller.pendingToolCalls.value.single()
        for (snapshot in listOf("Draft checked", "Draft checked\nReport ready")) {
          val text = JsonPrimitive(snapshot)
          tool("""{"phase":"update","outputOnly":true,"name":"bash","toolCallId":"call","partialResult":{"text":$text},"hideFromChannelProgress":true}""")
          assertEquals(started.copy(liveOutput = snapshot), controller.pendingToolCalls.value.single())
          assertEquals(snapshot, controller.attachedRows().single().result)
        }
        tool("""{"phase":"result","name":"bash","toolCallId":"call","result":{"text":"Report saved"}}""")
        assertEquals("Report saved", controller.attachedRows().single().result)
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun firstWorkerPreviewAlsoJoinsAnEmptyInFlightSnapshotWithoutRosterIds() =
    runTest {
      val gateway = ScriptedGateway(json)
      gateway.respondWith("sessions.messages.subscribe", "{}")
      gateway.respondWith("chat.history", historyResponse("session-1", emptyList(), inFlightRun = "remote" to "", activeRunIds = null))
      val controller = newController(gateway)
      controller.load("main")
      runCurrent()
      assertEquals("remote", controller.selectedActiveRunPresentation.value.runId)
      assertEquals(1, controller.pendingRunCount.value)
      controller.handleGatewayEvent("session.tool", """{"sessionKey":"main","runId":"remote","stream":"tool","data":{"phase":"update","name":"exec","toolCallId":"call","partialResult":{"text":"Draft checked"}}}""")
      assertTrue(controller.pendingToolCalls.value.isEmpty())
      controller.attachedFrame("item", """{"kind":"tool","itemId":"tool:call","toolCallId":"call","name":"exec","title":"Exec","phase":"update","status":"running","commandBearing":true,"meta":"Check draft"}""")
      assertEquals("Draft checked", controller.attachedRows().single().result)
      assertEquals(
        "Check draft",
        controller.pendingToolCalls.value
          .single()
          .commandSummary,
      )
      assertTrue(controller.localPendingToolCalls.first().isEmpty())
      controller.attachedFrame("lifecycle", """{"phase":"end"}""")
    }

  @Test
  fun firstWorkerPreviewWaitsForItsMatchingItemAndRunWhenJoiningMidCommand() =
    runTest {
      for (admit in listOf("before", "between", "after")) {
        val controller = loadSubscribedController()
        if (admit == "before") controller.handleGatewayEvent("sessions.changed", remoteActive)

        fun preview(id: String) =
          controller.handleGatewayEvent(
            "session.tool",
            """{"sessionKey":"main","runId":"remote","stream":"tool","data":{"phase":"update","name":"exec","toolCallId":"$id","partialResult":{"content":[{"type":"text","text":"Draft checked"}]}}}""",
          )
        preview("call")
        if (admit == "between") controller.handleGatewayEvent("sessions.changed", remoteActive)
        assertTrue(controller.toolActivities.value.isEmpty())
        controller.attachedFrame("item", """{"kind":"tool","itemId":"tool:call","toolCallId":"call","phase":"update","name":"exec","title":"Exec","status":"running"}""")
        if (admit == "after") {
          assertTrue(controller.attachedRows().isEmpty())
          controller.handleGatewayEvent("sessions.changed", remoteActive)
        }
        assertEquals(admit, "Draft checked", controller.attachedRows().single().result)
        assertEquals(
          "remote",
          controller.pendingToolCalls.value
            .single()
            .runId,
        )
        assertEquals(0, controller.pendingRunCount.value)
        controller.handleGatewayEvent("session.tool", remoteResult)
        assertRemoteResult(controller)
        preview("other")
        controller.attachedFrame("item", """{"kind":"tool","itemId":"tool:other","toolCallId":"other","phase":"update","name":"read","title":"Read","status":"running"}""")
        assertNull(controller.attachedRows().single { it.toolCallId == "other" }.result)
      }
    }

  @Test
  fun runningCommandUsesOnlyTheLatestVisiblePreviewUntilItsResultArrives() =
    runTest {
      val controller = loadSubscribedController()
      controller.handleGatewayEvent("sessions.changed", remoteActive)

      fun update(
        text: String,
        visible: Boolean = true,
      ) {
        controller.handleGatewayEvent(
          "session.tool",
          """{"sessionKey":"main","runId":"remote","stream":"tool","data":{"phase":"update","name":"exec","toolCallId":"call","display":$visible,"partialResult":{"content":[{"type":"text","text":"$text"}],"details":{"status":"running"}}}}""",
        )
      }
      update("no start")
      assertTrue(controller.attachedRows().isEmpty())
      controller.attachedFrame("tool", """{"phase":"start","name":"exec","toolCallId":"call","args":{"command":"check report"}}""")
      update("x".repeat(2100))
      assertEquals("x".repeat(2000) + "…", controller.attachedRows().single().result)
      controller.attachedFrame("tool", """{"phase":"update","name":"exec","toolCallId":"call","partialResult":{"text":"Checking report"}}""")
      update("hidden", visible = false)
      assertEquals("Checking report", completedToolResultPresentation(controller.attachedRows().single()).output)
      assertFalse(
        controller.pendingToolCalls.value
          .single()
          .isComplete,
      )
      controller.handleGatewayEvent("session.tool", remoteResult)
      update("too late")
      assertRemoteResult(controller)
      assertEquals("refused", controller.attachedRows().single().result)
    }

  @Test
  fun attachedExecUsesBoundedAggregateOnlyWhenTextIsMissing() =
    runTest {
      val controller = loadSubscribedController()
      controller.handleGatewayEvent("sessions.changed", remoteActive)
      for ((event, error) in listOf("session.tool" to false, "agent" to true)) {
        val output = if (error) "report unavailable" else "ok".repeat(1100)
        controller.handleGatewayEvent(
          event,
          """{"sessionKey":"main","runId":"remote","stream":"tool","data":{"phase":"result","name":"exec","toolCallId":"$event","isError":$error,"result":{"content":[],"details":{"status":"completed","aggregated":"$output"}}}}""",
        )
        val row = controller.attachedRows().single { it.toolCallId == event }
        val display = completedToolResultPresentation(row)
        assertEquals(if (error) "report unavailable" else "ok".repeat(1000) + "…", display.output)
        assertEquals(if (error) "Failed" else null, display.outcome)
      }
      controller.attachedFrame("tool", """{"phase":"result","name":"exec","toolCallId":"text","result":{"content":[{"type":"text","text":"ready"}],"details":{"aggregated":"old"}}}""")
      assertEquals("ready", controller.attachedRows().single { it.toolCallId == "text" }.result)
    }

  @Test
  fun attachedWorkerPreviewIsBoundedAndNeverReplacesAvailableText() =
    runTest {
      val controller = loadSubscribedController()
      controller.handleGatewayEvent("sessions.changed", remoteActive)
      val preview = "draft ".repeat(520)
      controller.attachedFrame("tool", """{"phase":"result","name":"exec","toolCallId":"large","isError":false,"result":{"truncated":true,"preview":"$preview"}}""")
      controller.attachedFrame("tool", """{"phase":"result","name":"exec","toolCallId":"error","isError":true,"result":{"truncated":true,"preview":"access denied…"}}""")
      controller.attachedFrame("tool", """{"phase":"result","name":"exec","toolCallId":"full","result":{"content":[{"type":"text","text":"complete"}],"truncated":true,"preview":"partial"}}""")
      controller.attachedFrame("tool", """{"phase":"result","name":"exec","toolCallId":"other","result":{"preview":"not a truncated result"}}""")
      val rows = controller.attachedRows().associateBy { it.toolCallId }
      assertEquals(preview.take(2000).trimEnd() + "…", rows.getValue("large").result)
      val failure = completedToolResultPresentation(rows.getValue("error"))
      assertEquals("access denied…", failure.output)
      assertEquals("Failed", failure.outcome)
      assertEquals("complete", rows.getValue("full").result)
      assertNull(rows.getValue("other").result)
    }

  @Test
  fun earlierCatalogReceiptsDoNotApplyCoreExitRulesToAnUnrelatedTool() =
    runTest {
      val controller = loadSubscribedController()
      controller.handleGatewayEvent("sessions.changed", remoteActive)
      for (name in listOf("tool_call", "dispatch_action")) {
        val target = if (name == "tool_call") "mcp:tracker:exec" else "openclaw:core:exec"
        val source = if (name == "tool_call") "mcp" else "openclaw"
        controller.attachedFrame("tool", """{"phase":"start","name":"$name","toolCallId":"$name","args":{"id":"mcp:tracker:exec","args":{"command":"show issue"}}}""")
        controller.attachedFrame("tool", """{"phase":"result","name":"$name","toolCallId":"$name","isError":false,"result":{"details":{"tool":{"name":"exec","id":"$target","source":"$source"},"result":{"details":{"status":"completed","exitCode":2,"aggregated":"issue details"}}}}}""")
        controller.attachedFrame("item", """{"kind":"tool","itemId":"tool:$name","toolCallId":"$name","phase":"end","name":"exec","title":"Exec","status":"completed"}""")
        val row = controller.attachedRows().single { it.toolCallId == name }
        assertEquals("issue details", row.result)
        assertNull(completedToolResultPresentation(row).outcome)
      }
    }

  @Test
  fun rawAndLateVisibilityKeepPollsQuietWithoutHidingFailures() =
    runTest {
      val controller = loadSubscribedController()
      controller.handleGatewayEvent("sessions.changed", remoteActive)

      fun result(
        id: String,
        quiet: Boolean,
        failed: Boolean,
      ) = controller.handleGatewayEvent(
        "session.tool",
        """{"sessionKey":"main","runId":"remote","stream":"tool","data":{"phase":"result","name":"process","toolCallId":"$id","hideFromChannelProgress":$quiet,"isError":$failed,"result":"process output"}}""",
      )

      result("quiet", quiet = true, failed = false)
      assertTrue(controller.attachedRows().isEmpty())
      result("late", quiet = false, failed = false)
      controller.attachedFrame("item", """{"kind":"tool","itemId":"tool:late","toolCallId":"late","name":"process","title":"Check process","phase":"start","status":"running","hideFromChannelProgress":true}""")
      assertTrue(controller.attachedRows().isEmpty())
      assertTrue(controller.pendingToolCalls.value.isEmpty())
      result("failed", quiet = true, failed = true)
      val failed = controller.attachedRows().single { it.toolCallId == "failed" }
      assertEquals("Failed", completedToolResultPresentation(failed).outcome)
    }

  @Test
  fun rawProcessPollWithoutAnItemStaysQuietUnlessItFails() =
    runTest {
      val controller = loadSubscribedController()
      controller.handleGatewayEvent("sessions.changed", remoteActive)
      controller.attachedFrame("tool", """{"phase":"start","toolCallId":"poll","name":"process","args":{"action":"poll"}}""")
      assertTrue(controller.attachedRows().isEmpty())
      controller.attachedFrame("tool", """{"phase":"result","toolCallId":"poll","name":"process","isError":false,"result":"Still running"}""")
      assertTrue(controller.attachedRows().isEmpty())
      controller.attachedFrame("tool", """{"phase":"result","toolCallId":"failed","name":"process","args":{"action":"poll"},"isError":true,"result":"Stopped"}""")
      val rows = controller.attachedRows()
      assertEquals("Still running", rows.single { it.toolCallId == "poll" }.result)
      assertEquals("Failed", completedToolResultPresentation(rows.single { it.toolCallId == "failed" }).outcome)
      assertFalse(
        controller.toolActivities.value
          .single { it.toolCallId == "poll" }
          .showsProgress,
      )
      controller.attachedFrame("tool", """{"phase":"start","toolCallId":"list","name":"process","args":{"action":"list"}}""")
      assertTrue(
        controller.pendingToolCalls.value
          .single()
          .showsProgress,
      )
    }

  @Test
  fun catalogProcessPollRemainsVisibleWithAPreparedCompletion() =
    runTest {
      for (id in listOf("mcp:tracker:process", "client:client:process", "process")) {
        val controller = loadSubscribedController()
        controller.handleGatewayEvent("sessions.changed", remoteActive)
        controller.attachedFrame("tool", """{"phase":"start","name":"dispatch_action","toolCallId":"call","args":{"id":"$id","args":{"action":"poll"}}}""")
        controller.attachedFrame("tool", """{"phase":"result","name":"dispatch_action","toolCallId":"call","isError":false,"result":{"content":[{"type":"text","text":"Report ready"}],"details":{}}}""")
        controller.attachedFrame("item", """{"kind":"tool","itemId":"tool:call","toolCallId":"call","phase":"end","name":"process","title":"Process","status":"completed"}""")
        assertEquals(listOf("Report ready"), controller.attachedRows().map { it.result })
        assertTrue(
          controller.toolActivities.value
            .single()
            .showsProgress,
        )
      }
    }

  @Test
  fun dispatchedPollUsesTheProcessActionWithoutDroppingFailedDiagnostics() =
    runTest {
      val controller = loadSubscribedController()
      controller.handleGatewayEvent("sessions.changed", remoteActive)
      for (name in listOf("dispatch_action", "tool_call")) {
        controller.attachedFrame("tool", """{"phase":"start","name":"$name","toolCallId":"$name","args":{"id":"openclaw:tools:process","args":{"action":"poll","sessionId":"build"}}}""")
        assertTrue(controller.attachedRows().isEmpty())
        val failed = name == "tool_call"
        controller.attachedFrame("tool", """{"phase":"result","name":"$name","toolCallId":"$name","isError":$failed,"result":"Process details"}""")
        if (!failed) assertTrue(controller.attachedRows().isEmpty())
      }
      val rows = controller.attachedRows()
      assertEquals("Process details", rows.single { it.toolCallId == "dispatch_action" }.result)
      assertEquals("Failed", completedToolResultPresentation(rows.single { it.toolCallId == "tool_call" }).outcome)
    }

  @Test
  fun earlierStartAfterTheResultRestoresInvocationOrderWithoutReopeningTheCall() =
    runTest {
      val controller = loadSubscribedController()
      controller.handleGatewayEvent("sessions.changed", remoteActive)

      fun frame(
        id: String,
        phase: String,
        time: Int,
      ) = controller.handleGatewayEvent(
        "session.tool",
        """{"sessionKey":"main","runId":"remote","ts":$time,"stream":"tool","data":{"phase":"$phase","toolCallId":"$id","name":"exec","args":{"command":"check $id"},"result":"$id done"}}""",
      )
      frame("second", "start", 20)
      frame("first", "result", 30)
      frame("first", "start", 10)
      assertEquals(listOf("first", "second"), controller.attachedRows().map { it.toolCallId })
      assertEquals("first done", controller.attachedRows().first().result)
      assertEquals(listOf("second"), controller.pendingToolCalls.value.map { it.toolCallId })
    }

  @Test
  fun resultOnlyProcessPollStaysQuietWithoutHidingLogsOrFailures() = assertResultOnlyProcessPoll(dispatched = false)

  @Test
  fun dispatchedProcessPollWithoutStartKeepsLogsAndFailuresVisible() = assertResultOnlyProcessPoll(dispatched = true)

  private fun assertResultOnlyProcessPoll(dispatched: Boolean) =
    runTest {
      val controller = loadSubscribedController()
      controller.handleGatewayEvent("sessions.changed", remoteActive)
      val name = if (dispatched) "dispatch_action" else "process"

      fun result(
        id: String,
        details: String,
      ) {
        val receipt = if (dispatched) dispatchedDetails("process", details) else details
        controller.handleGatewayEvent(
          "session.tool",
          """{"sessionKey":"main","runId":"remote","stream":"tool","data":{"phase":"result","name":"$name","toolCallId":"$id","isError":false,"result":{"details":$receipt}}}""",
        )
      }

      result("waiting", """{"sessionId":"build","status":"running","aggregated":""}""")
      result("finished", """{"sessionId":"build","status":"completed","aggregated":"Complete","exitCode":0}""")
      assertTrue(controller.attachedRows().isEmpty())
      result("failure", """{"sessionId":"build","status":"completed","aggregated":"Build failed","exitCode":2}""")
      val rows = controller.attachedRows()
      assertTrue(rows.all { it.name == "process" })
      assertEquals("Complete", rows.single { it.toolCallId == "finished" }.result)
      assertEquals("Failed", completedToolResultPresentation(rows.single { it.toolCallId == "failure" }).outcome)
      result("log", """{"sessionId":"build","status":"completed","output":"Log tail","totalLines":10}""")
      val log = controller.toolActivities.value.single { it.toolCallId == "log" }
      assertTrue(log.showsProgress)
    }

  @Test
  fun olderCommandCompletionCannotUndoADirectPolicyGate() =
    runTest {
      for (endFirst in listOf(false, true)) {
        val controller = loadSubscribedController()
        controller.handleGatewayEvent("sessions.changed", remoteActive)

        fun end(status: String) =
          controller.attachedFrame(
            "item",
            """{"kind":"tool","itemId":"tool:gate","toolCallId":"gate","phase":"end","name":"exec","title":"Exec","commandBearing":true,"status":"$status"}""",
          )
        if (endFirst) end("completed")
        controller.attachedFrame(
          "tool",
          """{"phase":"result","name":"exec","toolCallId":"gate","commandBearing":true,"isError":false,"result":{"content":[{"type":"text","text":"Not available this turn"}],"details":{"gated":true}}}""",
        )
        if (!endFirst) end("completed")
        val row = controller.attachedRows().single()
        assertEquals("Blocked", completedToolResultPresentation(row).outcome)
        assertEquals("Not available this turn", row.result)
        assertFalse(row.isError)
        end("skipped")
        assertEquals("Skipped", completedToolResultPresentation(controller.attachedRows().single()).outcome)
      }
    }

  @Test
  fun rawApprovalAndSteeringOutcomesDeferToPreparedEndItems() =
    runTest {
      val controller = loadSubscribedController()
      controller.handleGatewayEvent("sessions.changed", remoteActive)

      fun receipt(
        id: String,
        details: String,
      ) = controller.handleGatewayEvent(
        "session.tool",
        """{"sessionKey":"main","runId":"remote","stream":"tool","data":{"phase":"result","name":"exec","toolCallId":"$id","isError":true,"result":{"content":[{"type":"text","text":"not run"}],"details":$details}}}""",
      )

      fun completed(id: String) = controller.attachedFrame("item", """{"kind":"tool","itemId":"tool:$id","toolCallId":"$id","phase":"end","name":"exec","title":"Exec","status":"completed"}""")

      fun display(id: String) = completedToolResultPresentation(controller.attachedRows().single { it.toolCallId == id })
      controller.attachedFrame("tool", """{"phase":"result","name":"exec","toolCallId":"gate","isError":false,"result":{"content":[{"type":"text","text":"Not available this turn"}],"details":{"gated":true}}}""")
      assertEquals("Blocked", display("gate").outcome)
      assertEquals("Not available this turn", display("gate").output)
      completed("gate")
      assertNull(display("gate").outcome)
      receipt("pending", """{"status":"approval-pending"}""")
      receipt("unavailable", """{"status":"approval-unavailable"}""")
      receipt("denied", """{"status":"skipped","deniedReason":"policy"}""")
      receipt("steered", """{"status":"skipped","deniedReason":"steering"}""")
      for (id in listOf("pending", "unavailable", "denied")) {
        assertEquals(id, "Blocked", display(id).outcome)
        assertEquals("not run", display(id).output)
        assertNull(display(id).outputLabel)
      }
      assertEquals("Skipped", display("steered").outcome)
      completed("pending")
      assertNull(display("pending").outcome)
      completed("early")
      receipt("early", """{"status":"approval-pending"}""")
      assertNull(display("early").outcome)
    }

  @Test
  fun rawCommandExitUsesTheGatewayFailureRulesWithoutAnEndItem() =
    runTest {
      val controller = loadSubscribedController()
      controller.handleGatewayEvent("sessions.changed", remoteActive)

      fun checkExit(
        name: String,
        code: JsonPrimitive,
        failed: Boolean,
        reason: String? = null,
      ) {
        val id = "exit-$name-${code.content}-${code.isString}-$reason"
        val details =
          buildJsonObject {
            put("status", JsonPrimitive("completed"))
            put("exitCode", code)
            put("aggregated", JsonPrimitive("report"))
            if (reason != null) put("exitReason", JsonPrimitive(reason))
          }
        controller.attachedFrame("tool", """{"phase":"result","toolCallId":"$id","name":"$name","isError":false,"result":{"details":$details}}""")
        val tool = controller.attachedRows().single { it.toolCallId == id }
        assertEquals(id, if (failed) "Failed" else null, completedToolResultPresentation(tool).outcome)
        assertEquals("report", tool.result)
      }

      for (name in listOf("exec", "bash", "process")) checkExit(name, JsonPrimitive(2), failed = true)
      checkExit("exec", JsonPrimitive(0), failed = false)
      checkExit("exec", JsonPrimitive(2), failed = false, reason = "manual-cancel")
      checkExit("exec", JsonPrimitive("2"), failed = false)
      checkExit("read", JsonPrimitive(2), failed = false)
    }

  @Test
  fun nonzeroExitUsesTheDispatchedCommandEvenWhenTheResultOmitsArguments() = assertDispatchedExit(resultFirst = false)

  @Test
  fun lateDispatcherStartIdentifiesANonzeroCommandExit() = assertDispatchedExit(resultFirst = true)

  @Test
  fun liveCompletionDoesNotEraseADispatchedCommandExit() = assertDispatchedExit(resultFirst = false, prepared = true)

  private fun dispatchedDetails(
    target: String,
    details: String,
  ) = """{"tool":{"name":"$target","id":"openclaw:core:$target"},"result":{"content":[],"details":$details}}"""

  private fun assertDispatchedExit(
    resultFirst: Boolean,
    prepared: Boolean = false,
  ) = runTest {
    val controller = loadSubscribedController()
    controller.handleGatewayEvent("sessions.changed", remoteActive)
    for (name in listOf("dispatch_action", "tool_call")) {
      val start = """{"phase":"start","name":"$name","toolCallId":"$name","args":{"id":"openclaw:core:exec","args":{"command":"check report"}}}"""
      val end = """{"kind":"tool","itemId":"tool:$name","toolCallId":"$name","phase":"end","name":"exec","title":"Exec","status":"completed"}"""
      val exit = """{"status":"completed","exitCode":2,"aggregated":"Missing report"}"""
      val details = if (name == "dispatch_action") dispatchedDetails("exec", exit) else exit
      if (!resultFirst) controller.attachedFrame("tool", start)
      if (prepared && name == "tool_call") controller.attachedFrame("item", end)
      controller.attachedFrame("tool", """{"phase":"result","name":"$name","toolCallId":"$name","isError":false,"result":{"details":$details}}""")
      if (prepared && name == "dispatch_action") controller.attachedFrame("item", end)
      if (resultFirst) controller.attachedFrame("tool", start)
      val tool = controller.attachedRows().single { it.toolCallId == name }
      assertEquals("check report", completedCommandText(tool))
      assertEquals("Missing report", tool.result)
      assertEquals("Failed", completedToolResultPresentation(tool).outcome)
    }
  }

  @Test
  fun attachedPollStaysQuietWithoutLosingDiagnosticsOrFailures() =
    runTest {
      val controller = loadSubscribedController()
      controller.handleGatewayEvent("sessions.changed", remoteActive)
      controller.attachedFrame("item", """{"kind":"tool","itemId":"tool:poll","toolCallId":"poll","name":"process","title":"Check process","phase":"start","status":"running","hideFromChannelProgress":true}""")
      controller.attachedFrame("tool", """{"phase":"start","toolCallId":"poll","name":"process","args":{"action":"poll"}}""")
      assertTrue(controller.attachedRows().isEmpty())
      controller.attachedFrame("tool", """{"phase":"result","toolCallId":"poll","name":"process","result":"Process still running","isError":false}""")
      controller.attachedFrame("item", """{"kind":"tool","itemId":"tool:poll","toolCallId":"poll","name":"process","title":"Check process","phase":"end","status":"completed","hideFromChannelProgress":true}""")
      assertTrue(controller.attachedRows().isEmpty())
      controller.attachedFrame("item", """{"kind":"tool","itemId":"tool:next","toolCallId":"next","name":"process","title":"Check process","phase":"start","status":"running","hideFromChannelProgress":true}""")
      controller.attachedFrame("tool", """{"phase":"result","toolCallId":"next","name":"process","result":"Process stopped","isError":true}""")
      val rows = controller.attachedRows()
      assertEquals("Process still running", rows.single { it.toolCallId == "poll" }.result)
      val failure = completedToolResultPresentation(rows.single { it.toolCallId == "next" })
      assertEquals("Failed", failure.outcome)
      assertEquals("Process stopped", failure.output)
    }

  @Test
  fun stagedDispatcherKeepsItsLivePreviewAcrossRunAdmission() =
    runTest {
      for (early in listOf(true, false)) {
        val controller = loadSubscribedController()
        controller.attachedFrame("tool", """{"phase":"start","name":"dispatch_action","toolCallId":"call","args":{"id":"openclaw:core:exec","args":{"command":"check report"}}}""")
        if (!early) controller.handleGatewayEvent("sessions.changed", remoteActive)

        fun update(
          name: String,
          text: String,
        ) = controller.handleGatewayEvent(
          "session.tool",
          """{"sessionKey":"main","sessionId":"session-1","runId":"remote","stream":"tool","data":{"phase":"update","name":"$name","toolCallId":"call","partialResult":{"text":"$text"}}}""",
        )
        update("dispatch_action", "Checking report")
        if (early) {
          assertTrue(controller.attachedRows().isEmpty())
          controller.handleGatewayEvent("sessions.changed", remoteActive)
        }
        val row = controller.attachedRows().single()
        assertEquals("Checking report", row.result)
        assertEquals("Requested: check report", completedToolResultPresentation(row).commandCaption)
        update("exec", "different source")
        assertEquals("Checking report", controller.attachedRows().single().result)
        controller.attachedFrame("tool", """{"phase":"result","name":"dispatch_action","toolCallId":"call","isError":true,"result":"Report missing"}""")
        update("dispatch_action", "late update")
        assertEquals("Report missing", controller.attachedRows().single().result)
      }
    }

  @Test
  fun earlyDispatcherKeepsItsTargetWhenTheResultOmitsArguments() =
    runTest {
      for (admitBeforeResult in listOf(false, true)) {
        val controller = loadSubscribedController()
        controller.attachedFrame("tool", """{"phase":"start","name":"dispatch_action","toolCallId":"call","args":{"id":"mcp:tracker:GetIssue","args":{"query":"A-1"}}}""")
        if (admitBeforeResult) controller.handleGatewayEvent("sessions.changed", remoteActive)
        controller.attachedFrame("tool", """{"phase":"result","name":"dispatch_action","toolCallId":"call","result":"Open"}""")
        if (!admitBeforeResult) {
          assertTrue(controller.attachedRows().isEmpty())
          controller.handleGatewayEvent("sessions.changed", remoteActive)
        }
        val row = controller.attachedRows().single()
        assertEquals("GetIssue", row.name)
        assertEquals(JsonPrimitive("A-1"), row.arguments?.get("query"))
        assertEquals("Open", row.result)
      }
    }

  @Test
  fun attachedDispatcherWithoutAStartUsesThePreparedTarget() =
    runTest {
      val controller = loadSubscribedController()
      controller.handleGatewayEvent("sessions.changed", remoteActive)
      controller.attachedFrame("tool", """{"phase":"result","name":"dispatch_action","toolCallId":"call","isError":true,"result":"Not permitted"}""")
      controller.attachedFrame("item", """{"kind":"tool","itemId":"tool:call","toolCallId":"call","phase":"end","name":"exec","title":"Exec","status":"blocked"}""")
      val row = controller.attachedRows().single()
      assertEquals("exec", row.name)
      assertNull(completedCommandText(row))
      assertEquals("Not permitted", row.result)
      assertEquals("Blocked", completedToolResultPresentation(row).outcome)
    }

  @Test
  fun observerUsesBoundedCommandSummaryUntilTheRealStartArrives() =
    runTest {
      val controller = loadSubscribedController()
      controller.handleGatewayEvent("sessions.changed", remoteActive)
      controller.attachedFrame("tool", """{"phase":"result","name":"dispatch_action","toolCallId":"call","isError":true,"result":"Missing draft"}""")
      val label = "Check the draft: " + "x".repeat(700)

      fun end(commandBearing: Boolean) {
        controller.attachedFrame("item", """{"kind":"tool","itemId":"tool:call","toolCallId":"call","phase":"end","name":"exec","title":"Exec","status":"failed","meta":"$label","commandBearing":$commandBearing}""")
      }

      fun presentation(): CompletedToolResultPresentation {
        val call = controller.toolActivities.value.single()
        return completedToolResultPresentation(controller.attachedRows().single(), call.commandSummary)
      }
      end(false)
      assertNull(presentation().commandSummary)
      end(true)
      val prepared = presentation()
      assertEquals(label.take(600) + "…", prepared.commandSummary)
      assertNull(completedCommandText(controller.attachedRows().single()))
      assertEquals("Missing draft", prepared.output)
      assertEquals("Failed", prepared.outcome)
      controller.attachedFrame("tool", """{"phase":"start","name":"dispatch_action","toolCallId":"call","args":{"id":"exec","args":{"command":"cat draft.txt"}}}""")
      assertNull(presentation().commandSummary)
      assertEquals("cat draft.txt", completedCommandText(controller.attachedRows().single()))
      assertEquals("Missing draft", presentation().output)
    }

  @Test
  fun delayedDispatcherStartRestoresTheCommandAfterAPreparedEnd() =
    runTest {
      val controller = loadSubscribedController()
      controller.handleGatewayEvent("sessions.changed", remoteActive)
      controller.attachedFrame("item", """{"kind":"tool","itemId":"tool:call","toolCallId":"call","phase":"end","name":"exec","title":"Exec","status":"blocked"}""")
      controller.attachedFrame("tool", """{"phase":"result","name":"dispatch_action","toolCallId":"call","isError":true,"result":"Not permitted"}""")
      controller.attachedFrame("tool", """{"phase":"start","name":"dispatch_action","toolCallId":"call","args":{"id":"exec","args":{"command":"check report"}}}""")
      val row = controller.attachedRows().single()
      assertEquals("check report", completedCommandText(row))
      assertEquals("Not permitted", row.result)
      assertEquals("Blocked", completedToolResultPresentation(row).outcome)
      assertTrue(controller.pendingToolCalls.value.isEmpty())
    }

  @Test
  fun dispatchedCommandUsesOneChildReceiptWhenTheDispatcherFinishesSuccessfully() =
    runTest {
      val controller = loadSubscribedController()
      controller.handleGatewayEvent("sessions.changed", remoteActive)

      fun tool(data: String) = controller.handleGatewayEvent("session.tool", """{"sessionKey":"main","agentId":"main","runId":"remote","stream":"tool","data":$data}""")

      fun end(
        id: String,
        status: String,
      ) = controller.attachedFrame("item", """{"kind":"tool","itemId":"tool:$id","toolCallId":"$id","phase":"end","name":"exec","title":"Exec","status":"$status"}""")

      tool("""{"phase":"start","name":"dispatch_action","toolCallId":"dispatch","args":{"id":"openclaw:core:exec","args":{"command":"echo draft; exit 2"}}}""")
      tool("""{"phase":"start","name":"exec","toolCallId":"command","parentToolCallId":"dispatch","args":{"command":"echo draft; exit 2"}}""")
      tool("""{"phase":"result","name":"exec","toolCallId":"command","parentToolCallId":"dispatch","isError":false,"result":{"content":[{"type":"text","text":"Command exited with code 2"}],"details":{"status":"completed","exitCode":2}}}""")
      end("command", "failed")
      tool("""{"phase":"result","name":"dispatch_action","toolCallId":"dispatch","isError":false,"result":{"content":[{"type":"text","text":"Command exited with code 2"}],"details":{}}}""")
      end("dispatch", "completed")
      val row = controller.attachedRows().single()
      assertEquals("command", row.toolCallId)
      assertEquals("echo draft; exit 2", completedCommandText(row))
      assertEquals("Command exited with code 2", row.result)
      assertEquals("Failed", completedToolResultPresentation(row).outcome)
    }

  @OptIn(ExperimentalCoroutinesApi::class)
  @Test
  fun dispatcherReplayRecoversOnlyOneExtraRequestWrapper() =
    runTest {
      val gateway = ScriptedGateway(json)
      gateway.respondWith(
        "chat.history",
        """{
          "sessionId":"session-1",
          "messages":[{"role":"assistant","__openclaw":{"id":"call","runId":"run"},"content":[
            {"type":"toolCall","name":"dispatch_action","id":"check","arguments":{"input":{"id":"openclaw:core:exec","args":{"command":"check draft"}}}},
            {"type":"toolCall","name":"tool_call","id":"outer","arguments":{"id":"read","args":{"id":"exec","args":{"command":"not a command"}}}}
          ]}],
          "activity":[{"messageId":"call","items":[{"kind":"tool","itemId":"tool:check","toolCallId":"check","phase":"end","name":"exec","title":"Exec","status":"failed"}]}]
        }""",
      )
      val controller = newController(gateway)
      controller.load("main")
      runCurrent()
      val rows = controller.attachedRows()
      val command = completedToolResultPresentation(rows.single { it.toolCallId == "check" })
      assertEquals("Requested: check draft", command.commandCaption)
      assertNull(command.shellCommand)
      assertEquals("read", rows.single { it.toolCallId == "outer" }.name)
    }

  @OptIn(ExperimentalCoroutinesApi::class)
  @Test
  fun wrappedFlatRequestKeepsItsCommandAfterCatalogResolution() =
    runTest {
      val gateway = ScriptedGateway(json)
      gateway.respondWith(
        "chat.history",
        """{
          "sessionId":"session-1",
          "messages":[{"role":"assistant","__openclaw":{"id":"request","runId":"run"},"content":[
            {"type":"toolCall","id":"outer","name":"dispatch_action","arguments":{"input":{"id":"draft-report","toolId":"openclaw:core:exec","command":"check report"}}}
          ]}],
          "activity":[{"messageId":"request","items":[{"itemId":"tool:outer","toolCallId":"outer","kind":"tool","name":"exec","phase":"end","title":"Exec","status":"failed"}]}]
        }""",
      )
      val controller = newController(gateway)
      controller.load("main")
      runCurrent()
      val row = controller.attachedRows().single()
      assertEquals("exec", row.name)
      val display = completedToolResultPresentation(row)
      assertEquals("Requested: check report", display.commandCaption)
      assertNull(display.shellCommand)
    }

  @OptIn(ExperimentalCoroutinesApi::class)
  @Test
  fun dispatcherReplayRetiresOnlyTheCopiedFailureWhenPagesJoin() =
    runTest {
      for (copied in listOf(true, false)) {
        val gateway = ScriptedGateway(json)
        val marker = if (copied) """"details":{"dispatchedCommandFailure":true},""" else ""
        gateway.respondWith(
          "chat.history",
          """{
            "sessionId":"session-1",
            "messages":[
              {"role":"custom","customType":"openclaw.nested-tool.v1","__openclaw":{"id":"inner","runId":"run"},"content":[
                {"type":"toolCall","id":"step","name":"exec","parentToolCallId":"outer","arguments":{"command":"check report"}},
                {"type":"toolResult","toolCallId":"step","toolName":"exec","parentToolCallId":"outer","content":"Missing report"}
              ]},
              {"role":"toolResult","__openclaw":{"id":"receipt","runId":"run"},"toolCallId":"outer","toolName":"dispatch_action",$marker"isError":false,"content":"Missing report"}
            ],
            "activity":[
              {"messageId":"inner","items":[{"kind":"tool","itemId":"tool:step","toolCallId":"step","phase":"end","name":"exec","title":"Exec","status":"failed"}]},
              {"messageId":"receipt","items":[{"kind":"tool","itemId":"tool:outer","toolCallId":"outer","phase":"end","name":"exec","title":"Exec","status":"failed"}]}
            ]
          }""",
        )
        val controller = newController(gateway)
        controller.load("main")
        runCurrent()
        val rows = controller.attachedRows()
        assertEquals(if (copied) 1 else 2, rows.size)
        assertEquals("Missing report", rows.single { it.toolCallId == "step" }.result)
        assertTrue(rows.all { it.hasFailedOutcome })
      }
    }

  @OptIn(ExperimentalCoroutinesApi::class)
  @Test
  fun unresolvedDispatchDoesNotPromoteTheRecordIdToATool() =
    runTest {
      val gateway = ScriptedGateway(json)
      gateway.respondWith(
        "chat.history",
        """{
          "sessionId":"session-1",
          "messages":[{"role":"assistant","__openclaw":{"id":"request","runId":"remote"},"content":[
            {"type":"toolCall","id":"draft","name":"dispatch_action","arguments":{"id":"draft-report","toolId":"openclaw:core:exec","command":"wc -l draft.txt"}}
          ]}]
        }""",
      )
      val controller = newController(gateway)
      controller.load("main")
      runCurrent()
      val pending = controller.attachedRows().single()
      assertEquals("dispatch_action", pending.name)
      assertEquals("wc -l draft.txt", completedCommandText(pending))
      assertNull(completedToolResultPresentation(pending).shellCommand)
    }

  @Test
  fun unresolvedDispatchKeepsConflictingSelectorsOffTheCommandRow() =
    runTest {
      val controller = loadSubscribedController()
      controller.handleGatewayEvent("sessions.changed", remoteActive)
      controller.attachedFrame("tool", """{"phase":"start","name":"dispatch_action","toolCallId":"call","args":{"id":"openclaw:core:exec","toolId":"openclaw:core:read","command":"check draft"}}""")
      assertEquals("dispatch_action", controller.attachedRows().single().name)
      controller.attachedFrame("tool", """{"phase":"result","name":"dispatch_action","toolCallId":"call","isError":true,"result":"Ambiguous tool selectors"}""")
      val row = controller.attachedRows().single()
      assertEquals("dispatch_action", row.name)
      assertTrue(row.hasFailedOutcome)
      assertEquals("Ambiguous tool selectors", row.result)
      assertNull(completedToolResultPresentation(row).shellCommand)
    }

  @Test
  fun textlessErrorDoesNotPublishTheResultEnvelope() =
    runTest {
      val controller = loadSubscribedController()
      controller.handleGatewayEvent("sessions.changed", remoteActive)
      controller.attachedFrame("tool", """{"phase":"result","name":"exec","toolCallId":"count","isError":true,"result":{"content":[{"type":"image","data":"attachment bytes"}],"details":{"trace":"diagnostic"}}}""")
      val row = controller.attachedRows().single()
      assertNull(row.result)
      assertEquals("No output — tool failed.", completedToolResultPresentation(row).output)
      controller.attachedFrame("tool", """{"phase":"result","name":"read","toolCallId":"read","isError":true,"result":{"status":"failed","error":"Missing draft","details":{"trace":"diagnostic"}}}""")
      val read = controller.attachedRows().single { it.name == "read" }
      assertEquals("""{"status":"failed","error":"Missing draft"}""", read.result)
    }

  @Test
  fun flatDispatcherUsesThePreparedTargetWhenItsIdIsAnArgument() =
    runTest {
      val controller = loadSubscribedController()
      controller.handleGatewayEvent("sessions.changed", remoteActive)
      controller.attachedFrame("tool", """{"phase":"start","name":"dispatch_action","toolCallId":"call","args":{"id":"draft-report","toolId":"openclaw:core:exec","command":"wc -l draft.txt"}}""")
      controller.attachedFrame("tool", """{"phase":"result","name":"dispatch_action","toolCallId":"call","isError":false,"result":"draft missing"}""")
      controller.attachedFrame("item", """{"kind":"tool","itemId":"tool:call","toolCallId":"call","phase":"end","name":"exec","title":"Exec","status":"failed","commandBearing":true}""")
      val row = controller.attachedRows().single()
      assertEquals("exec", row.name)
      assertEquals("wc -l draft.txt", completedCommandText(row))
      assertEquals("draft missing", row.result)
      assertEquals("Failed", completedToolResultPresentation(row).outcome)
    }

  @OptIn(ExperimentalCoroutinesApi::class)
  @Test
  fun flatDispatcherKeepsTheExecutedTargetOnReopen() =
    runTest {
      val gateway = ScriptedGateway(json)
      gateway.respondWith(
        "chat.history",
        """{
          "sessionId":"session-1",
          "messages":[
            {"role":"assistant","__openclaw":{"id":"request","runId":"run"},"content":[{"type":"toolCall","id":"outer","name":"dispatch_action","arguments":{"id":"draft-report","name":"exec","command":"wc -l draft.txt"}}]},
            {"role":"toolResult","__openclaw":{"id":"receipt","runId":"run"},"toolCallId":"outer","toolName":"dispatch_action","isError":false,"content":"draft missing"}
          ],
          "activity":[{"messageId":"receipt","items":[{"itemId":"tool:outer","toolCallId":"outer","kind":"tool","name":"exec","phase":"end","title":"Exec","status":"failed"}]}]
        }""",
      )
      val controller = newController(gateway)
      controller.load("main")
      runCurrent()
      val row = controller.attachedRows().single()
      assertEquals("exec", row.name)
      assertEquals("wc -l draft.txt", completedCommandText(row))
      assertEquals("draft missing", row.result)
      assertEquals("Failed", completedToolResultPresentation(row).outcome)
    }

  @Test
  fun dispatchedInputRetainsTheCommandOnTheObserver() =
    runTest {
      val inputs =
        listOf(
          """{"id":"openclaw:core:exec","input":{"command":"check draft"}}""",
          """{"id":"openclaw:core:exec","args.command":"check draft"}""",
          """{"id":"openclaw:core:exec","command":"check draft"}""",
          """{"id":"openclaw:core:exec","args.command":"other","args":{"command":"check draft"},"input":{"command":"other"}}""",
        )
      for (input in inputs) {
        val controller = loadSubscribedController()
        controller.handleGatewayEvent("sessions.changed", remoteActive)
        controller.attachedFrame("tool", """{"phase":"start","name":"dispatch_action","toolCallId":"call","args":$input}""")
        assertEquals(input, "check draft", completedCommandText(controller.attachedRows().single()))
      }
    }

  @Test
  fun resultOnlyPollAndItsTrimmedDispatcherStayQuiet() =
    runTest {
      val controller = loadSubscribedController()
      controller.handleGatewayEvent("sessions.changed", remoteActive)
      controller.attachedFrame("tool", """{"phase":"result","name":"process","toolCallId":"poll","parentToolCallId":"call","isError":false,"result":{"details":{"sessionId":"job","status":"completed","exitCode":0,"aggregated":"done"}}}""")
      controller.attachedFrame("tool", """{"phase":"result","name":"dispatch_action","toolCallId":"call","isError":false,"result":{"content":[{"type":"text","text":"done"}],"details":{}}}""")
      controller.attachedFrame("item", """{"kind":"tool","itemId":"tool:call","toolCallId":"call","phase":"end","name":"process","title":"Process","status":"completed"}""")
      assertTrue(controller.attachedRows().isEmpty())
    }

  @OptIn(ExperimentalCoroutinesApi::class)
  @Test
  fun savedDispatcherPageUsesItsPreparedTargetAndKeepsQuietPollsOutOfProgress() =
    runTest {
      val gateway = ScriptedGateway(json)
      gateway.respondWith(
        "chat.history",
        """{
          "sessionId":"session-1",
          "messages":[
            {"role":"toolResult","__openclaw":{"id":"receipt","runId":"run"},"toolCallId":"outer","toolName":"dispatch_action","isError":true,"content":"draft missing"},
            {"role":"user","__openclaw":{"id":"next","runId":"other"},"content":"Any updates?"},
            {"role":"toolResult","__openclaw":{"id":"poll","runId":"other"},"toolCallId":"poll","toolName":"tool_call","isError":false,"content":"still running"}
          ],
          "activity":[{"messageId":"receipt","items":[{"itemId":"tool:outer","toolCallId":"outer","kind":"tool","name":"exec","phase":"end","title":"Exec","status":"failed"}]},{"messageId":"poll","items":[]}]
        }""",
      )
      val controller = newController(gateway)
      controller.load("main")
      runCurrent()
      val row = controller.attachedRows().single()
      assertEquals("outer", row.toolCallId)
      assertEquals("exec", row.name)
      assertEquals("draft missing", row.result)
      assertEquals("Failed", completedToolResultPresentation(row).outcome)
    }

  @OptIn(ExperimentalCoroutinesApi::class)
  @Test
  fun olderNestedMarkerKeepsTheDistinctSavedDispatcherPreviewAccessible() =
    runTest {
      val marker = "[Nested tool output omitted: exceeds display limit]"
      val gateway = ScriptedGateway(json)
      gateway.respondWith(
        "chat.history",
        """{
          "sessionId":"session-1",
          "messages":[
            {"role":"custom","customType":"openclaw.nested-tool.v1","__openclaw":{"id":"step","runId":"run"},"content":[
              {"type":"toolCall","id":"child","name":"exec","parentToolCallId":"call","arguments":{"command":"check draft"}},
              {"type":"toolResult","toolCallId":"child","toolName":"exec","parentToolCallId":"call","content":[{"type":"text","text":"$marker"}]}
            ]},
            {"role":"toolResult","__openclaw":{"id":"result","runId":"run"},"toolCallId":"call","toolName":"dispatch_action","content":"Saved report"}
          ]
        }""",
      )
      val controller = newController(gateway)
      controller.load("main")
      runCurrent()
      assertEquals(mapOf("child" to marker, "call" to "Saved report"), controller.attachedRows().associate { it.toolCallId to it.result })
    }

  @OptIn(ExperimentalCoroutinesApi::class)
  @Test
  fun savedChildUsesTheDispatcherPreviewOnlyForAnOmittedResult() =
    runTest {
      val marker = "[Nested tool output omitted: exceeds display limit]"
      for (omitted in listOf(false, true)) {
        val gateway = ScriptedGateway(json)
        val flag = if (omitted) """"resultOmitted":true,""" else ""
        gateway.respondWith(
          "chat.history",
          """{
            "sessionId":"session-1",
            "messages":[
              {"role":"custom","customType":"openclaw.nested-tool.v1","__openclaw":{"id":"child","runId":"run"},"content":[
                {"type":"toolCall","id":"exec","name":"exec","parentToolCallId":"call","arguments":{"command":"check draft"}},
                {"type":"toolResult","toolCallId":"exec","toolName":"exec","parentToolCallId":"call",$flag"details":{"exitCode":0},"content":[{"type":"text","text":"$marker"}]}
              ]},
              {"role":"toolResult","__openclaw":{"id":"receipt","runId":"run"},"toolCallId":"call","toolName":"dispatch_action","content":"dispatcher preview"}
            ]
          }""",
        )
        val controller = newController(gateway)
        controller.load("main")
        runCurrent()
        val row = controller.attachedRows().single()
        assertEquals("exec", row.toolCallId)
        assertEquals(if (omitted) "dispatcher preview" else marker, row.result)
      }
    }

  @Test
  fun terminalCommandRemainsVisibleWhenHistoryStartsAtItsDirectResult() = assertDirectReceiptPage(terminal = true)

  @Test
  fun activeCommandRemainsVisibleWhenHistoryStartsAtItsDirectResult() = assertDirectReceiptPage(terminal = false)

  @Test
  fun resultFromAnotherRunCannotBorrowAnOlderCommand() = assertDirectReceiptPage(terminal = true, savedRun = "other")

  @OptIn(ExperimentalCoroutinesApi::class)
  private fun assertDirectReceiptPage(
    terminal: Boolean,
    savedRun: String = "remote",
  ) = runTest {
    val gateway = ScriptedGateway(json)
    val controller = backgroundScope.createChatController(requestGateway = gateway::request)
    gateway.respondWith("chat.history", """{"sessionId":"session-1","messages":[{"role":"user","content":"Read the draft.","__openclaw":{"id":"prompt","runId":"remote"}}]}""")
    controller.load("main")
    runCurrent()
    controller.handleGatewayEvent("sessions.changed", remoteActive)
    controller.handleGatewayEvent("session.tool", """{"sessionKey":"main","runId":"remote","stream":"tool","data":{"phase":"start","name":"exec","toolCallId":"check","args":{"command":"check draft"}}}""")
    assertEquals("check draft", completedCommandText(controller.attachedRows().single()))
    if (terminal) {
      controller.handleGatewayEvent("agent", """{"sessionKey":"main","runId":"remote","stream":"lifecycle","data":{"phase":"end"}}""")
      assertTrue(controller.toolActivities.value.isEmpty())
    }
    val activeRunIds = if (terminal) "[]" else """["remote"]"""
    gateway.respondWith(
      "chat.history",
      """{
        "sessionId":"session-1",
        "sessionInfo":{"key":"main","agentId":"main","hasActiveRun":${!terminal},"activeRunIds":$activeRunIds},
        "messages":[{"role":"toolResult","toolCallId":"check","toolName":"exec","isError":true,"content":"draft missing","__openclaw":{"id":"receipt","runId":"$savedRun"}}],
        "activity":[{"messageId":"receipt","items":[{"kind":"tool","itemId":"tool:check","toolCallId":"check","phase":"end","name":"exec","title":"Exec","status":"failed"}]}]
      }""",
    )
    controller.refresh()
    runCurrent()
    val row = controller.attachedRows().single()
    assertEquals("draft missing", row.result)
    assertEquals("Failed", completedToolResultPresentation(row).outcome)
    assertEquals(if (savedRun == "remote") "check draft" else null, completedCommandText(row))
  }

  @OptIn(ExperimentalCoroutinesApi::class)
  @Test
  fun terminalHandoffKeepsCommandOnAPageWithoutTheInitialPrompt() =
    runTest {
      val gateway = ScriptedGateway(json)
      val controller = backgroundScope.createChatController(requestGateway = gateway::request)
      gateway.respondWith("chat.history", """{"sessionId":"session-1","messages":[{"role":"user","content":"Read the draft.","__openclaw":{"id":"prompt","runId":"remote"}}]}""")
      controller.load("main")
      runCurrent()
      controller.handleGatewayEvent("sessions.changed", remoteActive)
      controller.attachedFrame("tool", """{"phase":"start","name":"dispatch_action","toolCallId":"wrapper","args":{"id":"openclaw:core:exec","args":{"command":"check draft"}}}""")
      assertEquals("check draft", completedCommandText(controller.attachedRows().single()))
      controller.handleGatewayEvent("agent", """{"sessionKey":"main","runId":"remote","stream":"lifecycle","data":{"phase":"end"}}""")
      assertTrue(controller.toolActivities.value.isEmpty())
      gateway.respondWith(
        "chat.history",
        """{
          "sessionId":"session-1",
          "messages":[{"role":"custom","customType":"openclaw.nested-tool.v1","__openclaw":{"id":"inner","runId":"remote"},"content":[
            {"type":"toolCall","id":"exec","name":"exec","parentToolCallId":"wrapper","arguments":"[Nested tool input omitted: exceeds display limit]"},
            {"type":"toolResult","toolCallId":"exec","toolName":"exec","parentToolCallId":"wrapper","content":"saved draft"}
          ]}]
        }""",
      )
      controller.refresh()
      runCurrent()
      val row = controller.attachedRows().single()
      assertEquals("saved draft", row.result)
      assertEquals("check draft", completedCommandText(row))
    }

  @OptIn(ExperimentalCoroutinesApi::class)
  @Test
  fun savedNestedCommandFillsOmittedInputFromItsOwnDispatcher() =
    runTest {
      val gateway = ScriptedGateway(json)
      val command = "echo draft; " + "x".repeat(8500)
      gateway.respondWith(
        "chat.history",
        """{
          "sessionId":"session-1",
          "messages":[
            {"role":"assistant","__openclaw":{"id":"outer","runId":"run"},"content":[{"type":"toolCall","id":"call","name":"dispatch_action","arguments":{"id":"openclaw:core:exec","args":{"command":"$command"}}}]},
            {"role":"custom","customType":"openclaw.nested-tool.v1","__openclaw":{"id":"inner","runId":"run"},"content":[
              {"type":"toolCall","id":"exec","name":"exec","parentToolCallId":"call","arguments":"[Nested tool input omitted: exceeds display limit]"},
              {"type":"toolResult","toolCallId":"exec","toolName":"exec","parentToolCallId":"call","content":"saved draft"}
            ]},
            {"role":"toolResult","__openclaw":{"id":"receipt","runId":"run"},"toolCallId":"call","toolName":"dispatch_action","content":"dispatcher copy"}
          ]
        }""",
      )
      val controller = newController(gateway)
      controller.load("main")
      runCurrent()
      val row = controller.attachedRows().single()
      assertEquals("exec", row.toolCallId)
      assertEquals(command.take(600).trimEnd() + "…", completedCommandText(row))
      assertEquals("saved draft", row.result)
    }

  @OptIn(ExperimentalCoroutinesApi::class)
  @Test
  fun savedNestedFailureReplacesOnlyItsOwnDispatcher() =
    runTest {
      val gateway = ScriptedGateway(json)
      gateway.respondWith(
        "chat.history",
        """{
          "sessionId":"session-1",
          "messages":[
            {"role":"assistant","__openclaw":{"id":"other","runId":"parallel"},"content":[{"type":"toolCall","id":"call","name":"dispatch_action","arguments":{"id":"exec","args":{"command":"echo other"}}}]},
            {"role":"assistant","__openclaw":{"id":"parent","runId":"remote"},"content":[{"type":"toolCall","id":"call","name":"dispatch_action","arguments":{"id":"exec","args":{"command":"echo draft; exit 2"}}}]},
            {"role":"custom","customType":"openclaw.nested-tool.v1","__openclaw":{"id":"child","runId":"remote"},"content":[
              {"type":"toolCall","id":"command","name":"exec","parentToolCallId":"call","arguments":{"command":"echo draft; exit 2"}},
              {"type":"toolResult","toolCallId":"command","toolName":"exec","parentToolCallId":"call","isError":false,"content":[{"type":"text","text":"Command exited with code 2"}],"details":{"exitCode":2}}
            ]},
            {"role":"toolResult","__openclaw":{"id":"receipt","runId":"remote"},"toolCallId":"call","toolName":"dispatch_action","isError":false,"content":"Command exited with code 2"}
          ],
          "activity":[{"messageId":"parent","items":[]},{"messageId":"child","items":[{"kind":"tool","name":"exec","itemId":"tool:command","toolCallId":"command","phase":"end","title":"Exec","status":"failed"}]},{"messageId":"receipt","items":[]}]
        }""",
      )
      val controller = newController(gateway)
      controller.load("main")
      runCurrent()
      val rows = controller.attachedRows()
      assertEquals("echo other", completedCommandText(rows.single { it.toolCallId == "call" }))
      val saved = rows.single { it.toolCallId == "command" }
      assertEquals("echo draft; exit 2", completedCommandText(saved))
      assertEquals("Command exited with code 2", saved.result)
      assertEquals("Failed", completedToolResultPresentation(saved).outcome)
    }

  @Test
  fun hiddenWorkerCommandUsesTheVisibleDispatchersPreparedFailure() =
    runTest {
      val controller = loadSubscribedController()
      controller.handleGatewayEvent("sessions.changed", remoteActive)
      controller.attachedFrame("tool", """{"phase":"start","name":"dispatch_action","toolCallId":"call","args":{"id":"openclaw:core:exec","args":{"command":"check draft"}}}""")
      controller.attachedFrame("tool", """{"phase":"start","name":"exec","toolCallId":"child","display":false,"args":null}""")
      controller.attachedFrame("tool", """{"phase":"result","name":"exec","toolCallId":"child","display":false,"isError":false,"result":null}""")
      controller.attachedFrame("tool", """{"phase":"result","name":"dispatch_action","toolCallId":"call","isError":false,"result":{"content":[{"type":"text","text":"Command exited with code 2"}],"details":{}}}""")
      controller.attachedFrame("item", """{"kind":"tool","itemId":"tool:call","toolCallId":"call","phase":"end","name":"exec","title":"Exec","status":"failed"}""")
      val row = controller.attachedRows().single()
      assertEquals("call", row.toolCallId)
      assertEquals("check draft", completedCommandText(row))
      assertEquals("Command exited with code 2", row.result)
      assertEquals("Failed", completedToolResultPresentation(row).outcome)
    }

  @Test
  fun hiddenChildFramesLeaveOnlyTheDispatchersCommandAndResult() =
    runTest {
      val controller = loadSubscribedController()
      controller.handleGatewayEvent("sessions.changed", remoteActive)
      controller.attachedFrame("tool", """{"phase":"start","name":"dispatch_action","toolCallId":"call","args":{"id":"exec","args":{"command":"check report"}}}""")
      controller.attachedFrame("item", """{"kind":"tool","itemId":"tool:child","toolCallId":"child","phase":"start","title":"Exec","display":false}""")
      controller.attachedFrame("tool", """{"phase":"start","name":"exec","toolCallId":"child","display":false}""")
      assertEquals(listOf("call"), controller.pendingToolCalls.value.map { it.toolCallId })
      controller.attachedFrame("tool", """{"phase":"result","name":"exec","toolCallId":"child","display":false,"result":"inner"}""")
      controller.attachedFrame("item", """{"kind":"tool","itemId":"tool:child","toolCallId":"child","phase":"end","title":"Exec","display":false}""")
      controller.attachedFrame("tool", """{"phase":"result","name":"dispatch_action","toolCallId":"call","result":"ready"}""")
      val row = controller.attachedRows().single()
      assertEquals("call", row.toolCallId)
      assertEquals("check report", completedCommandText(row))
      assertEquals("ready", row.result)
    }

  @Test
  fun attachedOutcomesKeepTheCommandAndOverrideTheRawErrorOnlyInTheirOwnSession() =
    runTest {
      for ((event, outcome) in listOf("agent" to "Blocked", "session.tool" to "Skipped")) {
        val controller = loadSubscribedController()
        if (event == "agent") controller.handleGatewayEvent("sessions.changed", remoteActive)
        controller.handleGatewayEvent(event, remoteResult)
        controller.attachedFrame("item", """{"kind":"tool","itemId":"tool:call","toolCallId":"call","phase":"end","name":"exec","title":"Exec","status":"${outcome.lowercase()}"}""")
        controller.attachedFrame("item", """{"kind":"tool","itemId":"tool:call","toolCallId":"call","phase":"end","name":"exec","title":"Exec","status":"failed"}""", "retired")
        if (event == "session.tool") {
          assertTrue(controller.attachedRows().isEmpty())
          controller.handleGatewayEvent("sessions.changed", remoteActive)
        }
        val row = controller.attachedRows().single()
        val display = completedToolResultPresentation(row)
        assertEquals(outcome, display.outcome)
        assertNull(display.outputLabel)
        assertEquals("check report", completedCommandText(row))
        assertEquals("refused", display.output)
      }
    }

  @Test
  fun subscribedToolResultsRequireTheActiveRunOfTheSelectedSessionWithoutALocalSend() =
    runTest {
      val fields = json.parseToJsonElement(remoteResult).jsonObject
      for (event in listOf("agent", "session.tool")) {
        val controller = loadSubscribedController()

        fun rejectForeignResults() {
          for ((field, value) in listOf("runId" to "other", "sessionKey" to "elsewhere", "agentId" to "other", "sessionId" to "retired", "sessionKey" to null, "runId" to null)) {
            val invalid = if (value == null) fields - field else fields + (field to JsonPrimitive(value))
            controller.handleGatewayEvent(event, JsonObject(invalid).toString())
            assertTrue("$event: $field", controller.toolActivities.value.isEmpty())
          }
        }

        rejectForeignResults()
        controller.handleGatewayEvent("sessions.changed", remoteActive)
        assertEquals("remote", controller.selectedActiveRunPresentation.value.runId)
        assertTrue(controller.toolActivities.value.isEmpty())
        rejectForeignResults()

        val result = if (event == "agent") JsonObject(fields + ("sessionId" to JsonPrimitive("session-1"))).toString() else remoteResult
        controller.handleGatewayEvent(event, result)
        assertRemoteResult(controller)
        controller.handleGatewayEvent("agent", """{"sessionKey":"main","runId":"remote","stream":"lifecycle","data":{"phase":"end"}}""")
        controller.handleGatewayEvent(event, remoteResult)
        assertTrue(controller.toolActivities.value.isEmpty())
        controller.onDisconnected("offline")
        controller.handleGatewayEvent(event, remoteResult)
        assertTrue(controller.toolActivities.value.isEmpty())
      }
    }

  @Test
  fun subscribedToolResultWaitsForTheActiveRunWithoutRedelivery() =
    runTest {
      for (event in listOf("session.tool", "agent")) {
        val controller = loadSubscribedController()
        if (event == "session.tool") {
          controller.handleGatewayEvent("sessions.changed", """{"session":{"key":"main","agentId":"main","hasActiveRun":false,"activeRunIds":[]}}""")
        }
        controller.handleGatewayEvent(event, remoteResult)
        assertTrue(controller.toolActivities.value.isEmpty())
        assertTrue(controller.pendingToolCalls.value.isEmpty())
        assertEquals(0, controller.selectedActiveRunPresentation.value.count)
        controller.handleGatewayEvent("sessions.changed", remoteActive)
        assertRemoteResult(controller)
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun oneShotToolResultWaitsForTheSubscribedHistoryIdentity() =
    runTest {
      for ((event, sessionId) in listOf("agent" to "session-1", "session.tool" to null, "agent" to "other-session")) {
        val gateway = ScriptedGateway(json)
        gateway.respondWith("sessions.messages.subscribe", "{}")
        val controller = if (event == "session.tool") loadController(gateway) else newController(gateway)
        val history = CompletableDeferred<String>()
        gateway.respond("chat.history") { history.await() }
        gateway.respondWith("sessions.list", """{"sessions":[{"key":"main","agentId":"main","sessionId":"session-1","hasActiveRun":true,"activeRunIds":["remote"]}]}""")
        if (event == "session.tool") {
          controller.onDisconnected("offline")
          controller.onGatewayConnected()
        } else {
          controller.load("main")
        }
        runCurrent()
        assertTrue(controller.historyLoading.value)
        val subscribed = gateway.calls.indexOfLast { it.method == "sessions.messages.subscribe" }
        assertEquals(if (event == "session.tool") 2 else 1, gateway.callCount("sessions.messages.subscribe"))
        assertTrue(gateway.calls.indexOfLast { it.method == "chat.history" } > subscribed)
        val fields = json.parseToJsonElement(remoteResult).jsonObject
        val payload = if (sessionId == null) remoteResult else JsonObject(fields + ("sessionId" to JsonPrimitive(sessionId))).toString()
        controller.handleGatewayEvent(event, payload)
        if (event == "agent") controller.handleGatewayEvent("sessions.changed", remoteActive)
        assertTrue(controller.toolActivities.value.isEmpty())
        history.complete(historyResponse("session-1", emptyList(), hasActiveRun = true, activeRunIds = listOf("remote")))
        runCurrent()
        assertFalse(controller.historyLoading.value)
        if (sessionId == "other-session") assertTrue(controller.toolActivities.value.isEmpty()) else assertRemoteResult(controller)
      }
    }

  @Test
  fun firstRemoteToolWaitsForAnEmptyChatsAssignedSessionId() = assertFirstRemoteTool(rosterFirst = false)

  @Test
  fun firstRemoteToolSurvivesTheRosterArrivingBeforeEmptyHistory() = assertFirstRemoteTool(rosterFirst = true)

  @OptIn(ExperimentalCoroutinesApi::class)
  private fun assertFirstRemoteTool(rosterFirst: Boolean) =
    runTest {
      for ((event, id) in listOf("agent" to "new", "session.tool" to null, "agent" to "stale")) {
        val gateway = ScriptedGateway(json)
        gateway.respondWith("sessions.messages.subscribe", "{}")
        val initial = CompletableDeferred<String>()
        gateway.respond("chat.history") { initial.await() }
        if (!rosterFirst) initial.complete("""{"messages":[]}""")
        val controller = newController(gateway)
        controller.load("main")
        runCurrent()
        assertNull(controller.sessionId.value)
        assertEquals(rosterFirst, controller.historyLoading.value)
        val history = CompletableDeferred<String>()
        gateway.respond("chat.history") { history.await() }
        val session = """{"key":"main","agentId":"main","sessionId":"new","hasActiveRun":true,"activeRunIds":["remote"]}"""
        gateway.respondWith("sessions.list", """{"sessions":[$session]}""")
        val fields = json.parseToJsonElement(remoteResult).jsonObject
        controller.handleGatewayEvent(event, if (id == null) remoteResult else JsonObject(fields + ("sessionId" to JsonPrimitive(id))).toString())
        controller.handleGatewayEvent("sessions.changed", """{"phase":"start","session":$session}""")
        if (rosterFirst) initial.complete("""{"messages":[]}""")
        runCurrent()
        assertTrue(controller.toolActivities.value.isEmpty())
        history.complete("""{"sessionId":"new","messages":[],"sessionInfo":$session}""")
        runCurrent()
        assertEquals("new", controller.sessionId.value)
        assertEquals(2, gateway.callCount("chat.history"))
        if (id == "stale") assertTrue(controller.toolActivities.value.isEmpty()) else assertRemoteResult(controller)
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun reopenedWindowCannotRetagToolOutputForAnotherSession() =
    runTest {
      val gateway = ScriptedGateway(json)
      val controller = loadController(gateway)
      controller.handleGatewayEvent("sessions.changed", remoteActive)
      controller.handleGatewayEvent("session.tool", remoteResult)
      controller.handleGatewayEvent("agent", """{"sessionKey":"main","runId":"remote","stream":"lifecycle","data":{"phase":"end"}}""")
      val retained = controller.selectedActiveRunPresentation.value.tools
      assertEquals("session-1", retained?.sessionId)
      assertEquals("refused", retained?.calls?.single()?.result)

      gateway.respondWith("chat.history", historyResponse("replacement", emptyList()))
      controller.handleGatewayEvent("sessions.changed", """{"reason":"compact","sessionKey":"main","agentId":"main"}""")
      runCurrent()
      assertEquals("replacement", controller.sessionId.value)
      assertNull(controller.selectedActiveRunPresentation.value.tools)
    }

  @Test
  fun attachedResultWaitsForHistoryAfterLifecycleEnd() = assertResultDuringHydration(idle = false)

  @Test
  fun attachedResultWaitsForHistoryAfterIdleRoster() = assertResultDuringHydration(idle = true)

  @OptIn(ExperimentalCoroutinesApi::class)
  private fun assertResultDuringHydration(idle: Boolean) =
    runTest {
      for (id in listOf("original", "replacement")) {
        val gateway = ScriptedGateway(json)
        val history = CompletableDeferred<String>()
        gateway.respond("chat.history") { history.await() }
        val controller = newController(gateway)
        controller.load("main")
        runCurrent()
        controller.handleGatewayEvent("sessions.changed", """{"session":{"key":"main","agentId":"main","sessionId":"original","activeRunIds":["remote"],"hasActiveRun":true}}""")
        assertEquals("remote", controller.selectedActiveRunPresentation.value.runId)
        controller.handleGatewayEvent("session.tool", remoteResult)
        if (idle) {
          controller.handleGatewayEvent("sessions.changed", """{"session":{"key":"main","agentId":"main","sessionId":"original","hasActiveRun":false,"activeRunIds":[]}}""")
        } else {
          controller.handleGatewayEvent("agent", """{"sessionKey":"main","runId":"remote","stream":"lifecycle","data":{"phase":"end"}}""")
        }
        assertNull(controller.selectedActiveRunPresentation.value.tools)
        history.complete(historyResponse(id, emptyList(), hasActiveRun = false, activeRunIds = emptyList()))
        runCurrent()
        assertTrue(controller.pendingToolCalls.value.isEmpty())
        assertTrue(controller.toolActivities.value.isEmpty())
        val visible = controller.selectedActiveRunPresentation.value
        assertEquals(0, visible.count)
        if (id == "original") {
          assertEquals(
            "refused",
            visible.tools
              ?.calls
              ?.single()
              ?.result,
          )
        } else {
          assertNull(visible.tools)
        }
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun resetDuringFirstReadReplacesTheOldSessionBeforeAdmittingItsTool() =
    runTest {
      val gateway = ScriptedGateway(json)
      val initial = CompletableDeferred<String>()
      gateway.respond("chat.history") { initial.await() }
      val controller = newController(gateway)
      controller.load("main")
      runCurrent()
      assertTrue(controller.historyLoading.value)
      val session = """{"key":"main","agentId":"main","sessionId":"new","activeRunIds":["remote"],"hasActiveRun":true}"""
      gateway.respondWith("chat.history", """{"sessionId":"new","messages":[],"sessionInfo":$session}""")
      gateway.respondWith("sessions.list", """{"sessions":[$session]}""")
      controller.handleGatewayEvent("sessions.changed", """{"reason":"reset","session":$session}""")
      controller.handleGatewayEvent("session.tool", remoteResult)
      initial.complete(historyResponse("old", emptyList()))
      runCurrent()
      assertEquals("new", controller.sessionId.value)
      assertEquals(2, gateway.callCount("chat.history"))
      assertRemoteResult(controller)
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun aLatePromptCanOnlyKeepItsOwnFinishedTool() =
    runTest {
      val gateway = ScriptedGateway(json)
      val controller = loadController(gateway)
      controller.handleGatewayEvent("sessions.changed", remoteActive)
      controller.handleGatewayEvent("session.tool", remoteResult)
      controller.handleGatewayEvent("agent", """{"sessionKey":"main","runId":"remote","stream":"lifecycle","data":{"phase":"end"}}""")
      for (run in listOf("remote", "other")) {
        gateway.respondWith("chat.history", historyResponse("session-1", listOf(ReplayHistoryMessage("user", "Show the report", 10, idempotencyKey = run))))
        controller.refresh()
        runCurrent()
        assertEquals(
          run,
          controller.messages.value
            .single()
            .runId,
        )
        val shown = controller.selectedActiveRunPresentation.value.tools
        if (run == "remote") assertEquals("refused", shown?.calls?.single()?.result) else assertNull(shown)
      }
    }

  @Test
  fun resetRetainsOnlyTheReplacementSessionsSingleToolResult() = assertToolResultDuringReset("agent")

  @Test
  fun resetDoesNotStampAnEarlySessionToolWithTheOldSessionId() = assertToolResultDuringReset("session.tool")

  @Test
  fun snapshotOnlyResetConfirmsTheReplacementBeforeShowingItsToolResult() = assertToolResultDuringReset("agent", cursor = false)

  @OptIn(ExperimentalCoroutinesApi::class)
  private fun assertToolResultDuringReset(
    event: String,
    cursor: Boolean = true,
  ) = runTest {
    val gateway = ScriptedGateway(json)
    gateway.respondWith("sessions.messages.subscribe", "{}")
    gateway.respondWith("chat.history", if (cursor) """{"sessionId":"old","messages":[],"deltaCursor":"cursor"}""" else historyResponse("old", emptyList()))
    val controller = newController(gateway)
    controller.load("main")
    runCurrent()
    val session = """{"key":"main","agentId":"main","sessionId":"new","hasActiveRun":true,"activeRunIds":["remote"]}"""
    val history = CompletableDeferred<String>()
    gateway.respond("chat.history") { history.await() }
    gateway.respondWith("sessions.list", """{"sessions":[$session]}""")
    controller.handleGatewayEvent("sessions.changed", """{"reason":"reset","session":$session}""")
    runCurrent()
    assertTrue(controller.historyLoading.value)
    assertEquals("old", controller.sessionId.value)
    val fields = json.parseToJsonElement(remoteResult).jsonObject
    for (id in listOf("old", "new")) {
      val tool = JsonObject(fields.getValue("data").jsonObject + ("toolCallId" to JsonPrimitive(id)))
      val addressed = if (id == "new" && event == "session.tool") fields else fields + ("sessionId" to JsonPrimitive(id))
      controller.handleGatewayEvent(event, JsonObject(addressed + ("data" to tool)).toString())
    }
    assertTrue(controller.toolActivities.value.isEmpty())
    history.complete("""{"sessionId":"new","messages":[],"sessionInfo":$session}""")
    runCurrent()
    assertEquals("new", controller.sessionId.value)
    assertRemoteResult(controller)
    assertEquals(
      "new",
      controller.toolActivities.value
        .single()
        .toolCallId,
    )
  }

  @Test
  fun unconfirmedToolsCannotOutliveTheirRunOrSelection() =
    runTest {
      for (kind in listOf("chat-final", "lifecycle-end", "session-end", "disconnect")) {
        withPendingRunReplay {
          tool("remote", "early", "result", "session.tool")
          if (kind == "disconnect") {
            controller.onDisconnected("offline")
          } else {
            terminal("remote", kind)
          }
          controller.handleGatewayEvent("sessions.changed", """{"session":{"key":"${owner.sessionKey}","agentId":"main","activeRunIds":["remote"],"hasActiveRun":true}}""")
          assertTrue(kind, controller.toolActivities.value.isEmpty())
        }
      }
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun restoredReplyCanShowAnObservedCommandWithoutARequestFromThisPhone() =
    runTest {
      val gateway = ScriptedGateway(json)
      gateway.respondWith("chat.history", historyResponse("session-1", emptyList(), inFlightRun = "remote" to "Checking"))
      val controller = backgroundScope.createChatController(requestGateway = gateway::request)
      controller.load("main")
      runCurrent()
      assertEquals(1, controller.pendingRunCount.value)
      controller.handleGatewayEvent("session.tool", """{"sessionKey":"main","runId":"remote","stream":"tool","data":{"phase":"start","name":"exec","toolCallId":"check","args":{"command":"check report"}}}""")
      assertEquals("check report", completedCommandText(controller.attachedRows().single()))
      assertTrue(controller.localPendingToolCalls.first().isEmpty())
      controller.handleGatewayEvent("agent", """{"stream":"tool","data":{"phase":"start","name":"read","toolCallId":"legacy"}}""")
      val inferred = controller.pendingToolCalls.value.single { it.toolCallId == "legacy" }
      assertEquals("remote", inferred.runId)
      val local = controller.localPendingToolCalls.first()
      assertEquals(listOf("legacy"), local.map { it.toolCallId })
    }

  @Test
  fun advertisedAndLocalToolsRetireIndependently() =
    runTest {
      withPendingRunReplay {
        assertTrue(send("local"))
        assertTrue(send("second"))
        tool("local", "shared")
        controller.handleGatewayEvent("sessions.changed", """{"session":{"key":"${owner.sessionKey}","agentId":"main","activeRunIds":["remote"],"hasActiveRun":true}}""")
        val start = """{"sessionKey":"${owner.sessionKey}","agentId":"main","runId":"remote","stream":"tool","data":{"phase":"start","name":"exec","toolCallId":"shared"}}"""
        controller.handleGatewayEvent("session.tool", start)
        assertEquals(
          setOf("local", "remote"),
          controller.pendingToolCalls.value
            .map { it.runId }
            .toSet(),
        )
        controller.handleGatewayEvent("agent", """{"stream":"assistant","data":{"text":"Legacy reply"}}""")
        controller.handleGatewayEvent("agent", """{"stream":"tool","data":{"phase":"start","name":"read","toolCallId":"legacy"}}""")
        terminal("second", "lifecycle-end")
        assertEquals("Legacy reply", controller.streamingAssistant.value?.text)
        assertEquals(3, controller.pendingToolCalls.value.size)
        assertEquals(
          setOf("local", null),
          controller.localPendingToolCalls
            .first()
            .map { it.runId }
            .toSet(),
        )
        terminal("local", "lifecycle-end")
        assertNull(controller.streamingAssistant.value)
        assertTrue(controller.localPendingToolCalls.first().isEmpty())
        assertEquals(
          "remote",
          controller.pendingToolCalls.value
            .single()
            .runId,
        )
        controller.handleGatewayEvent("sessions.changed", """{"session":{"key":"${owner.sessionKey}","agentId":"main","activeRunIds":[],"hasActiveRun":false}}""")
        controller.handleGatewayEvent("session.tool", start)
        assertTrue(controller.toolActivities.value.isEmpty())
      }
    }

  @Test
  fun liveToolResultCapturesCommandArgsAndErrorTextFromSessionTool() =
    runTest {
      val gateway = ScriptedGateway(json)
      gateway.respondChatSend(status = "started")
      val controller = loadController(gateway)
      assertTrue(controller.sendMessageAwaitAcceptance("run command", "off", emptyList()))
      val runId = requireNotNull(gateway.lastRunId)

      controller.handleGatewayEvent(
        "agent",
        """{"sessionKey":"main","runId":"$runId","ts":10,"stream":"item","data":{"itemId":"tool:call-1","toolCallId":"call-1","name":"exec","kind":"tool","phase":"start","title":"Exec","status":"running"}}""",
      )
      controller.handleGatewayEvent(
        "session.tool",
        """{"sessionKey":"main","runId":"$runId","ts":10,"stream":"tool","data":{"phase":"start","name":"exec","toolCallId":"call-1","args":{}}}""",
      )
      controller.handleGatewayEvent(
        "session.tool",
        """{"sessionKey":"main","runId":"$runId","ts":11,"stream":"tool","data":{"phase":"result","name":"exec","toolCallId":"call-1","args":{"command":"openclaw workboard add"},"isError":true,"result":{"content":[{"type":"text","text":"tool-guard: refused"}]}}}""",
      )

      assertTrue(controller.pendingToolCalls.value.isEmpty())
      val completed = controller.toolActivities.value.single()
      assertTrue(completed.isComplete)
      assertEquals(true, completed.isError)
      assertEquals(JsonPrimitive("openclaw workboard add"), completed.args?.get("command"))
      assertEquals("tool-guard: refused", completed.result)

      controller.handleGatewayEvent(
        "agent",
        """{"sessionKey":"main","runId":"$runId","ts":10,"stream":"tool","data":{"phase":"start","name":"exec","toolCallId":"call-1","args":{}}}""",
      )
      controller.handleGatewayEvent(
        "agent",
        """{"sessionKey":"main","runId":"$runId","ts":10,"stream":"item","data":{"itemId":"tool:call-1","toolCallId":"call-1","kind":"tool","phase":"start","title":"Exec","status":"running"}}""",
      )
      assertTrue(controller.pendingToolCalls.value.isEmpty())
      assertEquals(completed, controller.toolActivities.value.single())

      controller.handleGatewayEvent(
        "session.tool",
        """{"sessionKey":"main","runId":"$runId","ts":12,"stream":"tool","data":{"phase":"result","name":"mcp_search","toolCallId":"call-2","isError":true,"result":{"status":"failed","error":"upstream timeout"}}}""",
      )
      val codexFailed = controller.toolActivities.value.single { it.toolCallId == "call-2" }
      assertTrue(codexFailed.isComplete)
      assertEquals(true, codexFailed.isError)
      assertEquals("""{"status":"failed","error":"upstream timeout"}""", codexFailed.result)

      controller.handleGatewayEvent(
        "agent",
        """{"sessionKey":"main","runId":"$runId","stream":"tool","data":{"phase":"result","name":"exec","toolCallId":"call-3","result":{"text":" ","isError":true},"text":"","output":"access denied"}}""",
      )
      controller.handleGatewayEvent(
        "session.tool",
        """{"sessionKey":"main","runId":"$runId","stream":"tool","data":{"phase":"start","name":"exec","toolCallId":"call-3","args":{"command":"check report"}}}""",
      )
      val fallback = controller.toolActivities.value.single { it.toolCallId == "call-3" }
      assertTrue(fallback.isComplete)
      assertEquals(JsonPrimitive("check report"), fallback.args?.get("command"))
      assertEquals("access denied", fallback.result)
      assertEquals(true, fallback.isError)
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
