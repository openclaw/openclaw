package ai.openclaw.app.chat

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class ChatControllerUsageStreamTest {
  private val json = Json { ignoreUnknownKeys = true }

  private data class StartedRun(
    val controller: ChatController,
    val gateway: ScriptedGateway,
    val runId: String,
  )

  @OptIn(ExperimentalCoroutinesApi::class)
  private suspend fun TestScope.startRun(): StartedRun {
    val gateway = ScriptedGateway(json)
    gateway.respondChatSend(status = "started")
    gateway.respondWith("chat.history", historyResponse("session-1", emptyList()))
    gateway.respondWith("question.list", """{"questions":[]}""")
    val controller = ChatController(scope = backgroundScope, commandOutbox = backgroundScope.createChatCommandOutbox(), cacheScope = { ChatCacheScope("gateway-test", 1L) }, json = json, requestGateway = gateway::request)
    controller.load("main")
    runCurrent()
    assertTrue(controller.sendMessageAwaitAcceptance("count this", "off", emptyList()))
    return StartedRun(controller, gateway, requireNotNull(gateway.lastRunId))
  }

  private fun usagePayload(
    runId: String,
    sequence: Long,
    outputTokens: String,
  ): String = """{"sessionKey":"main","runId":"$runId","seq":$sequence,"ts":10,"stream":"usage","data":{"outputTokens":$outputTokens}}"""

  private fun lifecyclePayload(
    runId: String,
    sequence: Long,
    phase: String,
  ): String = """{"sessionKey":"main","runId":"$runId","seq":$sequence,"ts":11,"stream":"lifecycle","data":{"phase":"$phase"}}"""

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun retryStatusFollowsRunOwnershipAndSequenceWithoutResettingUsage() =
    runTest {
      val (controller, _, runId) = startRun()
      val presentation = controller.selectedActiveRunPresentation

      fun status(
        id: String,
        seq: Long,
        data: String,
      ) {
        controller.handleGatewayEvent("agent", """{"sessionKey":"main","runId":"$id","seq":$seq,"ts":12,"stream":"run_status","data":$data}""")
      }

      val counted = """{"phase":"retrying","attempt":2,"maxAttempts":4}"""
      val resumed = """{"phase":"starting_model"}"""

      controller.handleGatewayEvent("agent", usagePayload(runId, 1L, "12"))
      val working = presentation.value
      status(runId, 3L, counted)
      status(runId, 2L, resumed)
      assertEquals(working.copy(retry = ChatRunRetry(2L, 4L, null)), presentation.value)

      val message = "Waiting for rate limit. Retrying in 12s."
      status(runId, 4L, """{"phase":"retrying","message":"$message"}""")
      controller.handleGatewayEvent("agent", usagePayload(runId, 5L, "15"))
      assertEquals(working.copy(outputTokens = 15L, retry = ChatRunRetry(null, null, message)), presentation.value)

      controller.handleGatewayEvent("agent", """{"sessionKey":"main","runId":"$runId","seq":6,"ts":13,"stream":"assistant","data":{"delta":"ok"}}""")
      status(runId, 6L, counted)
      assertEquals(working.copy(outputTokens = 15L), presentation.value)
      status(runId, 7L, counted)
      status(runId, 8L, resumed)
      assertEquals(working.copy(outputTokens = 15L), presentation.value)
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun unownedRetryIsNotReplayedWhenTheRunIsAdvertisedLater() =
    runTest {
      val gateway = ScriptedGateway(json)
      val controller = ChatController(scope = backgroundScope, commandOutbox = backgroundScope.createChatCommandOutbox(), cacheScope = { ChatCacheScope("gateway-test", 1L) }, json = json, requestGateway = gateway::request)
      val event = """{"sessionKey":"main","runId":"foreign","seq":2,"ts":12,"stream":"run_status","data":{"phase":"retrying","attempt":1,"maxAttempts":4}}"""
      controller.handleGatewayEvent("agent", event)
      controller.handleGatewayEvent("sessions.changed", advertise("foreign"))
      val presentation = controller.selectedActiveRunPresentation
      assertEquals("foreign", presentation.value.runId)
      assertNull(presentation.value.retry)
      controller.handleGatewayEvent("agent", event)
      assertEquals(ChatRunRetry(1L, 4L, null), presentation.value.retry)
      controller.handleGatewayEvent("agent", """{"sessionKey":"main","runId":"foreign","seq":3,"ts":13,"stream":"assistant","data":{"text":"remote"}}""")
      assertNull(presentation.value.retry)
      assertNull(controller.streamingAssistant.value)
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun historyClearsOnlyRetriesOlderThanAssistantOutput() =
    runTest {
      val (controller, gateway, runId) = startRun()
      fun waitAt(seq: Int) {
        controller.handleGatewayEvent("agent", """{"sessionKey":"main","runId":"$runId","seq":$seq,"ts":12,"stream":"run_status","data":{"phase":"retrying","reason":"rate_limit","message":"Retry in 12s"}}""")
      }
      fun reconnect(stream: String = "assistant", seq: Int = 4, data: String = "{}") {
        val event = """{"runId":"$runId","seq":$seq,"stream":"$stream","data":$data}"""
        gateway.respondWith(
          "chat.history",
          """{"sessionId":"session-1","messages":[],"inFlightRun":{"runId":"$runId","text":"ok","events":[$event]}}""",
        )
        controller.handleGatewayEvent("seqGap", null)
        runCurrent()
      }
      val presentation = controller.selectedActiveRunPresentation
      waitAt(3)
      assertEquals("rate_limit", presentation.value.retry?.reason)
      reconnect()
      assertNull(presentation.value.retry)
      waitAt(5)
      reconnect()
      assertEquals("rate_limit", presentation.value.retry?.reason)
      reconnect("tool", 6, """{"phase":"start","toolCallId":"tool-1","name":"read"}""")
      assertNull(presentation.value.retry)
      waitAt(7)
      reconnect("item", 8, """{"kind":"preamble","itemId":"item-1"}""")
      assertNull(presentation.value.retry)
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun fallbackSwitchEndsOnlyAnOlderRetryLiveAndFromHistory() =
    runTest {
      val (controller, gateway, id) = startRun()
      val presentation = controller.selectedActiveRunPresentation
      val retry = """{"phase":"retrying","reason":"rate_limit","message":"Waiting"}"""
      val fallback = """{"phase":"fallback_step","fallbackStepFinalOutcome":"next_fallback"}"""
      fun event(seq: Int, stream: String, data: String) =
        """{"sessionKey":"main","runId":"$id","seq":$seq,"ts":12,"stream":"$stream","data":$data}"""
      fun recover(payload: String) {
        gateway.respondWith(
          "chat.history",
          """{"sessionId":"session-1","messages":[],"inFlightRun":{"runId":"$id","text":"","events":[$payload]}}""",
        )
        controller.handleGatewayEvent("seqGap", null)
        runCurrent()
      }
      controller.handleGatewayEvent("agent", event(3, "run_status", retry))
      controller.handleGatewayEvent("agent", event(2, "lifecycle", fallback))
      assertNotNull(presentation.value.retry)
      controller.handleGatewayEvent("agent", event(4, "lifecycle", fallback))
      assertNull(presentation.value.retry)
      controller.handleGatewayEvent("agent", event(5, "run_status", retry))
      recover(event(4, "lifecycle", fallback))
      assertNotNull(presentation.value.retry)
      recover(event(6, "lifecycle", fallback))
      assertNull(presentation.value.retry)
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun legacyHistoryAfterToolWorkDoesNotReviveExpiredRateLimit() =
    runTest {
      val (controller, gateway, id) = startRun()
      val presentation = controller.selectedActiveRunPresentation
      fun recover(seq: Int, retryAt: Long) {
        val tool = """{"runId":"$id","seq":2,"stream":"tool","data":{"phase":"result","toolCallId":"read-1"}}"""
        val status = """{"runId":"$id","seq":$seq,"stream":"run_status","data":{"phase":"retrying","reason":"rate_limit","retryAt":$retryAt}}"""
        gateway.respondWith(
          "chat.history",
          """{"sessionId":"session-1","messages":[],"inFlightRun":{"runId":"$id","text":"","events":[$tool,$status]}}""",
        )
        controller.handleGatewayEvent("seqGap", null)
        runCurrent()
      }
      recover(3, 1L)
      assertNull(presentation.value.retry)
      recover(4, System.currentTimeMillis() + 60_000)
      assertNotNull(presentation.value.retry)
      recover(3, 1L)
      assertNotNull(presentation.value.retry)
      recover(4, 1L)
      assertNull(presentation.value.retry)
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun reconnectRestoresOnlyTheOwnedRetryAndIgnoresOlderEvents() =
    runTest {
      val (controller, gateway, runId) = startRun()
      val event = """{"runId":"$runId","seq":4,"stream":"run_status","data":{"phase":"retrying","attempt":2,"maxAttempts":4}}"""
      val foreign = """{"runId":"another-run","seq":5,"stream":"run_status","data":{"phase":"retrying","attempt":3,"maxAttempts":4}}"""
      gateway.respondWith(
        "chat.history",
        """{"sessionId":"session-1","messages":[],"inFlightRun":{"runId":"$runId","text":"","events":[$event,$foreign]}}""",
      )
      controller.handleGatewayEvent("seqGap", null)
      controller.handleGatewayEvent("agent", usagePayload(runId, 5L, "15"))
      runCurrent()
      val presentation = controller.selectedActiveRunPresentation
      assertEquals(15L, presentation.value.outputTokens)
      assertEquals(ChatRunRetry(2L, 4L, null), presentation.value.retry)
      controller.handleGatewayEvent("agent", """{"sessionKey":"main","runId":"$runId","seq":3,"ts":14,"stream":"assistant","data":{"text":"old"}}""")
      assertEquals(ChatRunRetry(2L, 4L, null), presentation.value.retry)
      controller.handleGatewayEvent("agent", """{"sessionKey":"main","runId":"$runId","seq":6,"ts":15,"stream":"assistant","data":{"text":"ok"}}""")
      assertNull(presentation.value.retry)
    }

  private fun advertise(vararg runIds: String): String = """{"reason":"patch","session":{"key":"main","agentId":"main","hasActiveRun":${runIds.isNotEmpty()},"activeRunIds":[${runIds.joinToString(",") { "\"$it\"" }}]}}"""

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun usageRequiresOwnershipAndKeepsHighestSequenceAndCumulativeMaximum() =
    runTest {
      val (controller, _, runId) = startRun()

      controller.handleGatewayEvent("agent", usagePayload(runId, 2L, "12"))
      controller.handleGatewayEvent("agent", usagePayload(runId, 1L, "90"))
      controller.handleGatewayEvent("agent", usagePayload(runId, 3L, "8"))
      controller.handleGatewayEvent("agent", usagePayload(runId, 4L, "0"))
      controller.handleGatewayEvent("agent", usagePayload("foreign", 5L, "99"))

      assertEquals(12L, controller.selectedActiveRunPresentation.value.outputTokens)
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun unsequencedTerminalWithoutRunIdSettlesSoleLocalRun() =
    runTest {
      val (controller, _, _) = startRun()

      controller.handleGatewayEvent(
        "agent",
        """{"sessionKey":"main","stream":"lifecycle","data":{"phase":"end"}}""",
      )

      assertEquals(0, controller.pendingRunCount.value)
      assertEquals(0, controller.selectedActiveRunPresentation.value.count)
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun unsequencedForeignTerminalDoesNotSettleSoleLocalRun() =
    runTest {
      val (controller, _, localRunId) = startRun()

      controller.handleGatewayEvent(
        "agent",
        """{"sessionKey":"main","runId":"foreign-run","stream":"lifecycle","data":{"phase":"end"}}""",
      )

      assertEquals(1, controller.pendingRunCount.value)
      assertEquals(localRunId, controller.selectedActiveRunPresentation.value.runId)
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun activeBooleanWithoutRunIdUsesStableSessionFallback() =
    runTest {
      val gateway = ScriptedGateway(json)
      val controller = ChatController(scope = backgroundScope, commandOutbox = backgroundScope.createChatCommandOutbox(), cacheScope = { ChatCacheScope("gateway-test", 1L) }, json = json, requestGateway = gateway::request)
      controller.handleGatewayEvent(
        "sessions.changed",
        """{"reason":"patch","session":{"key":"main","agentId":"main","hasActiveRun":true,"activeRunIds":[]}}""",
      )

      val presentation = controller.selectedActiveRunPresentation.value
      assertEquals(1, presentation.count)
      assertNull(presentation.runId)
      assertEquals("main:active", presentation.clockKey)
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun activeRunIdTombstoneClearsExactIdsWhileOmissionPreservesThem() =
    runTest {
      val gateway = ScriptedGateway(json)
      val controller = ChatController(scope = backgroundScope, commandOutbox = backgroundScope.createChatCommandOutbox(), cacheScope = { ChatCacheScope("gateway-test", 1L) }, json = json, requestGateway = gateway::request)
      controller.handleGatewayEvent("sessions.changed", advertise("run-exact"))
      assertEquals("run-exact", controller.selectedActiveRunPresentation.value.runId)

      controller.handleGatewayEvent(
        "sessions.changed",
        """{"reason":"patch","session":{"key":"main","agentId":"main","hasActiveRun":true}}""",
      )
      assertEquals("run-exact", controller.selectedActiveRunPresentation.value.runId)

      controller.handleGatewayEvent(
        "sessions.changed",
        """{"reason":"patch","session":{"key":"main","agentId":"main","hasActiveRun":true,"activeRunIds":null}}""",
      )
      assertEquals(1, controller.selectedActiveRunPresentation.value.count)
      assertNull(controller.selectedActiveRunPresentation.value.runId)
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun idlessReplacementRunGetsANewStartedAtClockKey() =
    runTest {
      val gateway = ScriptedGateway(json)
      val controller = ChatController(scope = backgroundScope, commandOutbox = backgroundScope.createChatCommandOutbox(), cacheScope = { ChatCacheScope("gateway-test", 1L) }, json = json, requestGateway = gateway::request)
      controller.handleGatewayEvent(
        "sessions.changed",
        """{"reason":"patch","session":{"key":"main","agentId":"main","status":"running","hasActiveRun":true,"activeRunIds":[],"startedAt":100}}""",
      )
      val firstClockKey = controller.selectedActiveRunPresentation.value.clockKey

      controller.handleGatewayEvent(
        "sessions.changed",
        """{"reason":"patch","session":{"key":"main","agentId":"main","status":"running","hasActiveRun":true,"activeRunIds":[],"startedAt":200}}""",
      )

      assertEquals("main:active:100", firstClockKey)
      assertEquals("main:active:200", controller.selectedActiveRunPresentation.value.clockKey)
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun terminalTombstoneIgnoresLaterStartAndUsageUntilOwnershipRemoval() =
    runTest {
      val gateway = ScriptedGateway(json)
      val controller = ChatController(scope = backgroundScope, commandOutbox = backgroundScope.createChatCommandOutbox(), cacheScope = { ChatCacheScope("gateway-test", 1L) }, json = json, requestGateway = gateway::request)
      controller.handleGatewayEvent("sessions.changed", advertise("server-run"))
      controller.handleGatewayEvent("agent", usagePayload("server-run", 1L, "20"))
      controller.handleGatewayEvent(
        "agent",
        """{"sessionKey":"main","runId":"server-run","seq":2,"ts":10,"stream":"assistant","data":{"text":"foreign"}}""",
      )
      assertNull(controller.streamingAssistant.value?.text)
      controller.handleGatewayEvent("agent", lifecyclePayload("server-run", 2L, "end"))
      controller.handleGatewayEvent("agent", lifecyclePayload("server-run", 3L, "start"))
      controller.handleGatewayEvent("agent", usagePayload("server-run", 4L, "40"))

      assertEquals(0, controller.selectedActiveRunPresentation.value.count)
      assertNull(controller.selectedActiveRunPresentation.value.outputTokens)

      controller.handleGatewayEvent("sessions.changed", advertise())
      controller.handleGatewayEvent("sessions.changed", advertise("server-run"))
      controller.handleGatewayEvent("agent", usagePayload("server-run", 1L, "40"))

      assertEquals(1, controller.selectedActiveRunPresentation.value.count)
      assertEquals(40L, controller.selectedActiveRunPresentation.value.outputTokens)
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun sequenceGapForConcurrentAdvertisedRunPreservesLocalPendingOwnership() =
    runTest {
      val (controller, gateway, localRunId) = startRun()
      controller.handleGatewayEvent("sessions.changed", advertise("server-run"))
      controller.handleGatewayEvent("agent", usagePayload(localRunId, 1L, "15"))
      controller.handleGatewayEvent(
        "agent",
        """{"sessionKey":"main","runId":"$localRunId","seq":2,"ts":10,"stream":"assistant","data":{"text":"partial"}}""",
      )
      gateway.respondWith(
        "chat.history",
        historyResponse(
          sessionId = "session-1",
          messages = emptyList(),
          inFlightRun = "server-run" to "",
        ),
      )

      controller.handleGatewayEvent("seqGap", null)
      assertNull(controller.selectedActiveRunPresentation.value.outputTokens)
      runCurrent()

      assertEquals(1, controller.pendingRunCount.value)
      assertEquals(localRunId, controller.selectedActiveRunPresentation.value.runId)
      assertNull(controller.selectedActiveRunPresentation.value.outputTokens)
      assertNull(controller.streamingAssistant.value?.text)
      assertTrue(gateway.callCount("chat.history") > 0)
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun ackRekeyPreservesOptimisticClockIdentity() =
    runTest {
      val gateway = ScriptedGateway(json)
      gateway.respondWith("question.list", """{"questions":[]}""")
      gateway.respondWith("chat.history", historyResponse("session-1", emptyList()))
      val requestSeen = CompletableDeferred<String>()
      val releaseAck = CompletableDeferred<Unit>()
      gateway.respond("chat.send") { paramsJson ->
        val clientRunId =
          json
            .parseToJsonElement(requireNotNull(paramsJson))
            .jsonObject["idempotencyKey"]!!
            .jsonPrimitive
            .content
        requestSeen.complete(clientRunId)
        releaseAck.await()
        """{"runId":"server-run","status":"started"}"""
      }
      val controller = ChatController(scope = backgroundScope, commandOutbox = backgroundScope.createChatCommandOutbox(), cacheScope = { ChatCacheScope("gateway-test", 1L) }, json = json, requestGateway = gateway::request)
      controller.load("main")
      runCurrent()
      val send = async { controller.sendMessageAwaitAcceptance("hello", "off", emptyList()) }
      val clientRunId = requestSeen.await()
      runCurrent()
      val before = controller.selectedActiveRunPresentation.value

      releaseAck.complete(Unit)
      assertTrue(send.await())
      runCurrent()
      val after = controller.selectedActiveRunPresentation.value

      assertEquals(clientRunId, before.runId)
      assertEquals("server-run", after.runId)
      assertNotNull(before.clockKey)
      assertEquals(before.clockKey, after.clockKey)
    }
}
