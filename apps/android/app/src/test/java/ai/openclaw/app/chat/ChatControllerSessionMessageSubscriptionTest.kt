package ai.openclaw.app.chat

import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayRequestRejected
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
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
        assertEquals(if (method == "sessions.messages.subscribe") JsonPrimitive(true) else null, body["includeLiveToolOutput"])
        assertTrue("includeApprovals" !in body)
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
  fun onlyAnUnsupportedLiveOutputOptionRetriesTheExistingSubscription() =
    runTest {
      val unsupported = "invalid sessions.messages.subscribe params: at root: unexpected property 'includeLiveToolOutput'"
      for (message in listOf(unsupported, "missing scope")) {
        val attempts = mutableListOf<String>()
        val subscription =
          ChatSessionMessageSubscription(
            request = { _, _, params ->
              attempts.add(params)
              if (attempts.size == 1) throw GatewayRequestRejected(ErrorShape("INVALID_REQUEST", message))
              "{}"
            },
            methodAdvertised = { true },
          )
        subscription.ensure("gateway", first, "main")
        assertEquals(if (message == unsupported) 2 else 1, attempts.size)
        val initial = Json.parseToJsonElement(attempts.first()).jsonObject
        assertEquals(JsonPrimitive(true), initial["includeLiveToolOutput"])
        if (message == unsupported) {
          assertEquals(initial - "includeLiveToolOutput", Json.parseToJsonElement(attempts.last()).jsonObject)
          subscription.ensure("gateway", first, "main")
          assertEquals(2, attempts.size)
        }
      }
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
