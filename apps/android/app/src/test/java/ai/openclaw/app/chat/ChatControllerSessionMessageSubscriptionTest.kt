package ai.openclaw.app.chat

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
class ChatControllerSessionMessageSubscriptionTest {
  private val first = "agent:main:subscribed-first"
  private val second = "agent:main:subscribed-second"

  private fun page(id: String) = """{"sessionId":"physical-$id","messages":[{"role":"user","content":"hello","__openclaw":{"id":"$id-user"}}],"deltaCursor":"d1","defaults":{"modelProvider":"test","model":"model"}}"""

  private fun subscriptionCalls(requests: List<Pair<String, String?>>) =
    requests
      .filter { it.first.startsWith("sessions.messages.") }
      .map { (method, params) ->
        val body = Json.parseToJsonElement(checkNotNull(params)).jsonObject
        assertEquals("main", body["agentId"]?.jsonPrimitive?.content)
        assertEquals("android-chat", body["subscriptionId"]?.jsonPrimitive?.content)
        "${method.removePrefix("sessions.messages.")} ${body["key"]?.jsonPrimitive?.content}"
      }

  @Test
  fun openChatSubscribesBeforeHistoryAndRendersLiveCustomRow() =
    runTest {
      val custom = """{"role":"custom","customType":"plugin.note","content":"Plugin note","display":true,"__openclaw":{"id":"live-custom"}}"""
      val delta = CompletableDeferred<String>()
      val (controller, requests) =
        backgroundScope.chatControllerTestSetup {
          respond("chat.history") { params -> if (params.orEmpty().contains("\"cursor\"")) delta.await() else page("first") }
        }
      controller.load(first)
      runCurrent()
      val methods = requests.map { it.first }
      assertTrue(methods.indexOf("sessions.messages.subscribe") in 0 until methods.indexOf("chat.history"))
      assertEquals(listOf("subscribe $first"), subscriptionCalls(requests))

      val event = """{"sessionKey":"$first","agentId":"main","message":$custom}"""
      controller.handleGatewayEvent("session.message", event)
      runCurrent()

      fun rendered() = controller.messages.value.any { it.entryId == "live-custom" && it.role == "custom" }
      assertTrue("live row renders before the transcript read settles", rendered())

      delta.complete("""{"kind":"delta","messages":[$event],"deltaCursor":"d2","sessionInfo":{"sessionId":"physical-first","activeLeafEntryId":"live-custom"}}""")
      runCurrent()
      assertTrue("the confirming delta keeps the row", rendered())
    }

  @Test
  fun aSlowSessionListDoesNotHoldBackTheNextSavedMessage() =
    runTest {
      val refreshHistory = CompletableDeferred<Unit>()
      val sessionList = CompletableDeferred<Unit>()
      var holdSessionList = false
      var listing = false
      var saved = 1
      var refreshing = false
      val (controller, _) =
        backgroundScope.chatControllerTestSetup {
          respond("chat.history") {
            if (refreshing) {
              refreshing = false
              refreshHistory.await()
            }
            historyResponse("physical-first", (1..saved).map { ReplayHistoryMessage("assistant", "m$it", it.toLong(), entryId = "m$it") })
          }
          respond("sessions.list") { _ ->
            if (holdSessionList) {
              listing = true
              sessionList.await()
            }
            emptyChatGatewayResponse("sessions.list")
          }
        }
      controller.load(first)
      runCurrent()
      refreshing = true
      controller.refresh()
      runCurrent()

      fun save(): String? {
        saved += 1
        controller.handleGatewayEvent("session.message", """{"sessionKey":"$first","agentId":"main","phase":"message"}""")
        runCurrent()
        return controller.messages.value
          .lastOrNull()
          ?.entryId
      }
      holdSessionList = true
      assertEquals("m2", save())
      assertTrue(listing)
      assertEquals("m3", save())
    }

  @Test
  fun switchingAndReconnectingMoveTheSubscription() =
    runTest {
      val (controller, requests) =
        backgroundScope.chatControllerTestSetup {
          respond("chat.history") { params -> page(if (params.orEmpty().contains(second)) "second" else "first") }
        }
      controller.load(first)
      runCurrent()
      controller.refresh()
      runCurrent()
      controller.load(second)
      runCurrent()
      assertEquals(listOf("subscribe $first", "unsubscribe $first", "subscribe $second"), subscriptionCalls(requests))

      controller.onDisconnected("test")
      controller.onGatewayConnected()
      runCurrent()
      assertEquals(
        listOf("subscribe $first", "unsubscribe $first", "subscribe $second", "subscribe $second"),
        subscriptionCalls(requests),
      )
    }
}
