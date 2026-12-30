package ai.openclaw.app.chat

import ai.openclaw.app.ui.chat.ChatTimelineItem
import ai.openclaw.app.ui.chat.buildTimeline
import ai.openclaw.app.ui.chat.completedToolResultPresentation
import ai.openclaw.app.ui.chat.prepareChatHistory
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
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
      var delta = CompletableDeferred<String>()
      val initialPage = Json.parseToJsonElement(page("first")).jsonObject
      val script = Json.parseToJsonElement("""{"role":"assistant","content":[{"type":"toolCall","id":"live-script","name":"exec","arguments":{"input":"1 + 1"}}],"__openclaw":{"id":"script-call"}}""")
      val unpairedActivity = """[{"messageId":"script-call","items":[{"itemId":"tool:live-script","toolCallId":"live-script","name":"exec","kind":"tool","phase":"end","title":"Exec","unpairedCall":true}]}]"""
      val initialHistory =
        JsonObject(
          initialPage +
            mapOf(
              "messages" to JsonArray(initialPage.getValue("messages").jsonArray + script),
              "activity" to Json.parseToJsonElement(unpairedActivity),
            ),
        ).toString()
      val (controller, requests) =
        backgroundScope.chatControllerTestSetup {
          respond("chat.history") { params -> if (params.orEmpty().contains("\"cursor\"")) delta.await() else initialHistory }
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

      delta.complete("""{"kind":"delta","messages":[$event],"deltaCursor":"d2","activity":$unpairedActivity,"sessionInfo":{"sessionId":"physical-first","activeLeafEntryId":"live-custom"}}""")
      runCurrent()
      assertTrue("the confirming delta keeps the row", rendered())

      assertEquals(
        true,
        controller.messages.value
          .single { it.entryId == "script-call" }
          .activity
          ?.single()
          ?.unpairedCall,
      )
      delta = CompletableDeferred()
      val result = """{"role":"toolResult","toolCallId":"live-script","toolName":"exec","content":"aborted","isError":false,"__openclaw":{"id":"live-script-result"}}"""
      val resultEvent = """{"sessionKey":"$first","agentId":"main","message":$result}"""
      controller.handleGatewayEvent("session.message", resultEvent)
      runCurrent()
      val received = controller.messages.value.single { it.entryId == "live-script-result" }
      assertEquals(null, received.activity)
      assertEquals(
        "aborted",
        received.content
          .single()
          .toolActivity
          ?.result,
      )
      controller.handleGatewayEvent("agent", """{"sessionKey":"$first","stream":"item","data":{"itemId":"tool:live-script","toolCallId":"live-script","name":"exec","kind":"tool","phase":"end","title":"Exec","status":"completed"}}""")
      runCurrent()
      assertTrue(controller.toolActivities.value.any { it.toolCallId == "live-script" && it.activity?.status == "completed" })
      val prepared = prepareChatHistory(controller.messages.value, first, "agent:main:main")
      val timeline = prepared.buildTimeline(0, controller.toolActivities.value, null, expandedWorkKeys = prepared.workSpans.map { it.key }.toSet())
      val tool =
        timeline.items
          .filterIsInstance<ChatTimelineItem.ToolActivity>()
          .flatMap { it.tools }
          .single { it.activity.toolCallId == "live-script" }
      assertEquals("Real session.message output must survive before prepared refresh", "aborted", tool.activity.result)
      assertTrue(completedToolResultPresentation(tool.activity).expandable)
      assertEquals(false, delta.isCompleted)
      delta.complete("""{"kind":"delta","messages":[$resultEvent],"deltaCursor":"d3","sessionInfo":{"sessionId":"physical-first","activeLeafEntryId":"live-script-result"}}""")
      runCurrent()
      assertTrue("the confirming delta keeps the custom row", rendered())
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
