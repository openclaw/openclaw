package ai.openclaw.app.chat

import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayRequestRejected
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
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
class SideChatTest {
  private val parentKey = "agent:work:dashboard:parent"
  private val sideKey = "agent:work:dashboard:side"
  private val gateway = ScriptedGateway(chatControllerTestJson)

  private fun TestScope.openChat(parentHistory: String): Pair<ChatController, SideChats> {
    gateway.respondWith("sessions.create", """{"key":"$sideKey"}""")
    gateway.respondWith("sessions.messages.subscribe", "{}")
    gateway.respondWith("sessions.messages.unsubscribe", "{}")
    gateway.respond("chat.history") { params ->
      if (gateway.sessionKeyOf(params) == sideKey) {
        """{"sessionId":"side-id","messages":[
          {"role":"user","content":"Book Studio 47","__openclaw":{"transcriptPosition":{"source":"p","rawSeq":1,"inherited":true}}}
        ]}"""
      } else {
        parentHistory
      }
    }

    fun controller(scope: kotlinx.coroutines.CoroutineScope) = scope.createChatController(cacheScope = { ChatCacheScope("gateway-test", 1L) }, requestGateway = gateway::request)
    val parent = controller(this)
    parent.load(parentKey)
    runCurrent()
    return parent to SideChats(this, { parent }, { true }, ::controller)
  }

  @Test
  fun sideChatAnswersApartFromABusyParent() =
    runTest {
      val (parent, sideChats) =
        openChat(
          """{"sessionId":"parent-id","sessionInfo":{"hasActiveRun":true,"activeRunIds":["busy"]},"inFlightRun":{"runId":"busy","text":"working"},
            "messages":[{"role":"user","content":"Book Studio 47"}]}""",
        )
      val sideChat = requireNotNull(sideChats.open())
      runCurrent()
      val create = gateway.calls.single { it.method == "sessions.create" }
      val params = chatControllerTestJson.parseToJsonElement(requireNotNull(create.paramsJson)).jsonObject
      assertEquals(JsonPrimitive("side-chat"), params["surface"])
      assertEquals(JsonPrimitive("last-completed"), params["forkFrom"])
      assertEquals(JsonPrimitive(parentKey), params["parentSessionKey"])
      assertTrue(
        sideChat.controller.messages.value
          .single()
          .displayPosition
          ?.inherited == true,
      )

      gateway.respondChatSend("started")
      assertTrue(sideChat.controller.sendMessageAwaitAcceptance("Which room?", "off", emptyList(), expectedOwner = sideChat.owner))
      runCurrent()
      assertEquals(sideKey, gateway.sessionKeyOf(gateway.calls.single { it.method == "chat.send" }.paramsJson))
      val answer = chatDeltaPayload(sideKey, requireNotNull(gateway.lastRunId), 1, null, "Studio 47")
      parent.handleGatewayEvent("chat", answer)
      sideChat.controller.handleGatewayEvent("chat", answer)
      assertEquals(
        "Studio 47",
        sideChat.controller.streamingAssistant.value
          ?.text,
      )
      assertEquals("working", parent.streamingAssistant.value?.text)
      assertEquals(parentKey, parent.sessionKey.value)
      sideChats.retire()
      parent.onGatewayScopeChanging(retireRunState = true)
    }

  @Test
  fun refusedSideChatExplainsWhyInTheOpenChat() =
    runTest {
      val (parent, sideChats) = openChat("""{"sessionId":"parent-id","messages":[{"role":"user","content":"Hi"}]}""")
      gateway.respond("sessions.create") { throw GatewayRequestRejected(ErrorShape("INVALID_REQUEST", "parent session is too large to fork")) }
      assertNull(sideChats.open())
      assertTrue(
        parent.errorText.value
          .orEmpty()
          .contains("too large to fork"),
      )
    }

  @Test
  fun emptyChatHasNothingToAskAbout() =
    runTest {
      val (_, sideChats) = openChat("""{"sessionId":"parent-id","messages":[]}""")
      assertFalse(sideChats.canOpen())
    }
}
