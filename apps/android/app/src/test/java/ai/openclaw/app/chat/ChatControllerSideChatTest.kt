package ai.openclaw.app.chat

import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayRequestNotEnqueued
import ai.openclaw.app.gateway.GatewayRequestRejected
import ai.openclaw.app.gateway.GatewaySession
import ai.openclaw.app.gateway.Question
import ai.openclaw.app.gateway.QuestionRecord
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
class ChatControllerSideChatTest {
  private val parentKey = "agent:work:dashboard:parent"
  private val childKey = "agent:work:dashboard:side"
  private val gateway = ScriptedGateway(chatControllerTestJson)
  private var methods = setOf("sessions.create")
  private var capabilities = setOf("session-side-chat-v1", "session-scoped-model-catalog")
  private var writable = true
  private var connection = ChatCacheScope("gateway-test", 1L)

  private fun TestScope.loadParent(
    history: String = """{"sessionId":"parent-id","messages":[]}""",
    lease: GatewaySession.RequestLease? = null,
  ): ChatController {
    gateway.respondWith("sessions.create", """{"key":"$childKey"}""")
    gateway.respondWith("sessions.messages.subscribe", "{}")
    gateway.respondWith("sessions.messages.unsubscribe", "{}")
    gateway.respond("chat.history") { params ->
      if (gateway.sessionKeyOf(params) == childKey) """{"sessionId":"side-id","messages":[]}""" else history
    }
    return createChatController(
      cacheScope = { connection },
      gatewayAdvertisesMethod = { it in methods },
      gatewayAdvertisesCapability = { it in capabilities },
      captureRequestLease = lease?.let { captured -> { _ -> captured } },
      requestGateway = gateway::request,
    ).also {
      it.load(parentKey)
      runCurrent()
    }
  }

  private suspend fun ChatController.open() = openSideChat({ writable }) { it.createChatCommandOutbox() }

  @Test
  fun preDispatchRefusalLeavesTheComposerAsTheOnlyRecoveryOwner() =
    runTest {
      val parent = loadParent()
      val child = requireNotNull(parent.open())
      try {
        gateway.respond("chat.send") { throw GatewayRequestNotEnqueued("restarting") }
        assertFalse(child.sendMessageAwaitAcceptance("keep this", "off", emptyList()))
        runCurrent()
        assertTrue(child.outboxItems.value.isEmpty())
      } finally {
        parent.closeSideChat(child)
      }
    }

  @Test
  fun rejectedSideChatRestoresDraftWithoutLeavingAnotherRetryOwner() =
    runTest {
      val parent = loadParent()
      val child = requireNotNull(parent.open())
      try {
        gateway.respond("chat.send") { throw GatewayRequestRejected(ErrorShape("INVALID_REQUEST", "blocked by session policy")) }
        assertFalse(child.sendMessageAwaitAcceptance("keep this", "off", emptyList(), idempotencyKey = "side-id-1"))
        runCurrent()
        assertTrue(child.outboxItems.value.isEmpty())
        assertEquals(1, gateway.callCount("chat.send"))
        gateway.respondChatSend("started")
        assertTrue(child.sendMessageAwaitAcceptance("keep this", "off", emptyList(), idempotencyKey = "side-id-1"))
        assertEquals(2, gateway.callCount("chat.send"))
      } finally {
        parent.closeSideChat(child)
      }
    }

  @Test
  fun terminalQuestionWithoutSessionKeyReachesOnlyTheOwningChild() =
    runTest {
      val parent = loadParent()
      val child = requireNotNull(parent.open())
      try {
        val pending =
          QuestionRecord(
            id = "ask_side",
            questions = listOf(Question(questionId = "q", header = "Choice", question = "Which room?", options = emptyList())),
            agentId = "work",
            sessionKey = childKey,
            createdAtMs = 1_000,
            expiresAtMs = Long.MAX_VALUE,
            status = "pending",
          )
        parent.handleGatewayEvent("question.requested", chatControllerTestJson.encodeToString(pending))
        parent.handleGatewayEvent("question.resolved", """{"id":"other","status":"cancelled"}""")
        assertEquals(
          "pending",
          child.questions.value
            .single()
            .record.status,
        )
        parent.handleGatewayEvent("question.resolved", """{"id":"ask_side","status":"answered"}""")
        assertEquals(
          "answered",
          child.questions.value
            .single()
            .record.status,
        )
      } finally {
        parent.closeSideChat(child)
      }
    }

  @Test
  fun disconnectRetiresTheChildWithoutChangingTheSelectedParent() =
    runTest {
      val parent = loadParent()
      val child = requireNotNull(parent.open())
      parent.onDisconnected("offline")
      runCurrent()
      assertEquals(parentKey, parent.sessionKey.value)
      assertFalse(child.sendMessageAwaitAcceptance("stale", "off", emptyList()))
      assertEquals(0, gateway.callCount("chat.send"))
    }

  @Test
  fun busyPrivateForkUsesCapturedAgentAndKeepsParentSelected() =
    runTest {
      val parent = loadParent("""{"sessionId":"parent-id","sessionInfo":{"incognito":true,"hasActiveRun":true,"activeRunIds":["busy"]},"inFlightRun":{"runId":"busy","text":"working"},"messages":[]}""")
      val generation = parent.selectionGeneration.value
      val child = requireNotNull(parent.open())
      try {
        val request = gateway.calls.single { it.method == "sessions.create" }
        val params = chatControllerTestJson.parseToJsonElement(requireNotNull(request.paramsJson)).jsonObject
        assertEquals(JsonPrimitive(parentKey), params["parentSessionKey"])
        assertEquals(JsonPrimitive("work"), params["agentId"])
        assertEquals(JsonPrimitive(true), params["fork"])
        assertEquals(JsonPrimitive(true), params["incognito"])
        assertEquals(JsonPrimitive("last-completed"), params["forkFrom"])
        assertEquals(JsonPrimitive("side-chat"), params["surface"])
        assertEquals(parentKey, parent.sessionKey.value)
        assertEquals(generation, parent.selectionGeneration.value)
        assertEquals(childKey, child.sessionKey.value)
        assertEquals(0, gateway.callCount("chat.send"))
        gateway.respondChatSend("started")
        assertTrue(child.sendMessageAwaitAcceptance("side only", "off", emptyList()))
        runCurrent()
        assertEquals(childKey, gateway.sessionKeyOf(gateway.calls.single { it.method == "chat.send" }.paramsJson))
        val run = requireNotNull(gateway.lastRunId)
        parent.handleGatewayEvent("chat", chatDeltaPayload(childKey, run, 1, null, "answer"))
        assertEquals("answer", child.streamingAssistant.value?.text)
        assertEquals("working", parent.streamingAssistant.value?.text)
      } finally {
        parent.closeSideChat(child)
      }
      runCurrent()
      assertFalse(child.sendMessageAwaitAcceptance("stale", "off", emptyList()))
      assertTrue(child.messages.value.isEmpty())
      parent.onGatewayScopeChanging(retireRunState = true)
      val subscribe = gateway.calls.single { it.method == "sessions.messages.subscribe" }
      assertEquals(subscribe.paramsJson, gateway.calls.single { it.method == "sessions.messages.unsubscribe" }.paramsJson)
    }

  @Test
  fun requiresAdvertisedWritableGatewayAndSavedMutableParent() =
    runTest {
      val parent = loadParent()
      assertTrue(parent.canOpenSideChat())
      methods = emptySet()
      assertFalse(parent.canOpenSideChat())
      methods = setOf("sessions.create")
      capabilities = emptySet()
      assertFalse(parent.canOpenSideChat())
      capabilities = setOf("session-side-chat-v1")
      writable = false
      assertNull(parent.open())
      assertFalse(parent.errorText.value.isNullOrBlank())
      assertFalse(loadParent("""{"messages":[]}""").canOpenSideChat())
      assertFalse(loadParent("""{"sessionId":"id","sessionInfo":{"modelSelectionLocked":true},"messages":[]}""").canOpenSideChat())
      assertEquals(0, gateway.callCount("sessions.create"))
    }

  @Test
  fun changedSelectionBeforeSocketEnqueuePreventsFork() =
    runTest {
      val ready = CompletableDeferred<Unit>()
      val resume = CompletableDeferred<Unit>()
      val lease =
        GatewaySession.RequestLease(connection.gatewayId) { method, params, _, enqueue ->
          if (method == "sessions.create") {
            ready.complete(Unit)
            resume.await()
          }
          enqueue {}
          gateway.request(method, params)
        }
      val parent = loadParent(lease = lease)
      val opening = async { parent.open() }
      ready.await()
      parent.load("agent:work:dashboard:other")
      resume.complete(Unit)
      assertNull(opening.await())
      assertEquals(0, gateway.callCount("sessions.create"))
    }

  @Test
  fun ignoresReusedParentKeyAndRetiredGatewayHistory() =
    runTest {
      val parent = loadParent()
      gateway.respondWith("sessions.create", """{"key":"$parentKey"}""")
      assertNull(parent.open())
      assertFalse(parent.errorText.value.isNullOrBlank())
      assertEquals(0, gateway.callCount("sessions.messages.subscribe"))
      val request = gateway.calls.single { it.method == "sessions.create" }
      val params = chatControllerTestJson.parseToJsonElement(requireNotNull(request.paramsJson)).jsonObject
      assertNull(params["incognito"])
      assertNull(params["forkFrom"])
      connection = ChatCacheScope("gateway-test", 2L)
      assertFalse(parent.canOpenSideChat())
    }

  @Test
  fun failedSubscriptionReleasesVisitAndConnectionChangeRejectsOldChild() =
    runTest {
      val parent = loadParent()
      gateway.respond("sessions.messages.subscribe") { error("unavailable") }
      assertNull(parent.open())
      runCurrent()
      assertFalse(parent.errorText.value.isNullOrBlank())
      assertEquals(1, gateway.callCount("sessions.messages.unsubscribe"))
      gateway.respondWith("sessions.messages.subscribe", "{}")
      val child = requireNotNull(parent.open())
      try {
        connection = ChatCacheScope("other", 2L)
        parent.onGatewayScopeChanging()
        assertFalse(child.sendMessageAwaitAcceptance("stale", "off", emptyList()))
        assertEquals(0, gateway.callCount("chat.send"))
      } finally {
        parent.closeSideChat(child)
      }
    }
}
