package ai.openclaw.app.chat

import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayRequestRejected
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.advanceTimeBy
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
  fun openChatSubscribesBeforeHistoryAndRendersLiveCustomRow() = verifyLiveRow(listSnapshotAt = 1, expectedTokens = 200L, expectedInput = 800L)

  @Test
  fun newerSessionListKeepsItsUsageAfterLiveHistory() = verifyLiveRow(listSnapshotAt = 3, expectedTokens = 300L)

  @Test
  fun olderHistoryCannotReplaceAnAlreadyVisibleList() = verifyLiveRow(listSnapshotAt = 3, expectedTokens = 300L, listFirst = true)

  private fun verifyLiveRow(
    listSnapshotAt: Int,
    expectedTokens: Long,
    expectedInput: Long = 500L,
    listFirst: Boolean = false,
  ) = runTest {
    val custom = """{"role":"custom","customType":"plugin.note","content":"Plugin note","display":true,"__openclaw":{"id":"live-custom"}}"""
    val gateway = backgroundScope.chatControllerTestSetup { respond("chat.history", page("first")) }
    val (controller, requests) = gateway
    controller.load(first)
    runCurrent()
    val methods = requests.map { it.first }
    assertTrue(methods.indexOf("sessions.messages.subscribe") in 0 until methods.indexOf("chat.history"))
    assertEquals(listOf("subscribe $first"), subscriptionCalls(requests))

    val roster = CompletableDeferred<String>()
    gateway.respond("sessions.list") { roster.await() }
    gateway.respond("chat.history", """{"kind":"delta","messages":[],"deltaCursor":"refreshed","sessionInfo":{"sessionId":"physical-first"}}""")
    val beforeRefresh = requests.size
    controller.refresh()
    runCurrent()
    assertTrue(requests.drop(beforeRefresh).any { it.first == "sessions.list" })

    val delta = CompletableDeferred<String>()
    gateway.respond("chat.history") { delta.await() }
    val event = """{"sessionKey":"$first","agentId":"main","message":$custom}"""
    controller.handleGatewayEvent("session.message", event)
    runCurrent()

    fun rendered() = controller.messages.value.any { it.entryId == "live-custom" && it.role == "custom" }
    assertTrue("live row renders before the session list and transcript read settle", rendered())

    fun lastCursor(): String? {
      val request = requests.last { it.first == "chat.history" }.second
      val params = Json.parseToJsonElement(checkNotNull(request)).jsonObject
      return params["cursor"]?.jsonPrimitive?.content
    }
    assertEquals("refreshed", lastCursor())

    val serverNow = System.currentTimeMillis() - 600_000L

    fun finishList() {
      roster.complete("""{"ts":$serverNow,"sessions":[{"key":"$first","sessionId":"physical-first","totalTokens":300,"snapshotAt":$listSnapshotAt,"inputTokens":500,"outputTokens":50,"label":"Project"}]}""")
      runCurrent()
    }
    if (listFirst) finishList()
    delta.complete("""{"kind":"delta","messages":[$event],"deltaCursor":"d2","sessionInfo":{"sessionId":"physical-first","activeLeafEntryId":"live-custom","snapshotAt":2,"totalTokens":200,"inputTokens":800,"snoozedUntil":${serverNow + 300_000L}}}""")
    runCurrent()
    assertTrue("the confirming delta keeps the row", rendered())
    if (!listFirst) {
      val confirmed = controller.sessions.value.single { it.key == first }
      assertEquals(200L, confirmed.totalTokens)
      val partial = CompletableDeferred<String>()
      gateway.respond("chat.history") { partial.await() }
      controller.handleGatewayEvent("session.message", event)
      runCurrent()
      assertEquals("d2", lastCursor())
      if (listSnapshotAt == 1) finishList()
      partial.complete("""{"kind":"delta","messages":[],"deltaCursor":"d3","sessionInfo":{"sessionId":"physical-first","snapshotAt":4}}""")
      runCurrent()
      if (listSnapshotAt != 1) finishList()
    }
    val selected = controller.sessions.value.single { it.key == first }
    assertEquals("Project", selected.label)
    assertEquals(expectedTokens, selected.totalTokens)
    assertEquals(expectedInput, selected.inputTokens)
    assertEquals(50L, selected.outputTokens)
    if (listSnapshotAt == 1) assertTrue(selected.isSnoozed(System.currentTimeMillis()))
  }

  @Test
  fun liveSessionMessageKeepsOptimisticPhotoMessageId() =
    runTest {
      val sendAck = CompletableDeferred<String>()
      val historyHold = CompletableDeferred<String>()
      val gateway =
        backgroundScope.chatControllerTestSetup {
          respond("chat.history", page("first"))
          respond("chat.send") { sendAck.await() }
        }
      val (controller) = gateway
      controller.load(first)
      runCurrent()
      backgroundScope.launch {
        controller.sendMessageAwaitAcceptance(
          message = "",
          thinkingLevel = "off",
          attachments = listOf(OutgoingAttachment("image", "image/png", "photo.png", "AQIDBA==")),
        )
      }
      runCurrent()
      gateway.respond("chat.history") { historyHold.await() }
      val optimistic = controller.messages.value.last()
      val key = checkNotNull(optimistic.idempotencyKey)
      val photo = """{"role":"user","idempotencyKey":"$key","content":[{"type":"image","url":"/media/inbound/sent.png","mimeType":"image/png"}],"__openclaw":{"id":"live-photo"}}"""
      controller.handleGatewayEvent("session.message", """{"sessionKey":"$first","agentId":"main","message":$photo}""")
      runCurrent()
      val confirmed = controller.messages.value.last()
      assertEquals("live-photo", confirmed.entryId)
      assertEquals(optimistic.id, confirmed.id)
      assertEquals("photo.png", confirmed.content.single { it.type == "image" }.fileName)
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

  @Test
  fun rejectedSubscriptionIsRetriedUntilTheOpenChatHasLiveText() =
    runTest {
      var rejections = 2
      val (controller, requests) =
        backgroundScope.chatControllerTestSetup {
          respond("chat.history") { page("first") }
          respond("sessions.messages.subscribe") { if (rejections-- > 0) throw GatewayRequestRejected(ErrorShape("UNAVAILABLE", "busy")) else "{}" }
        }
      controller.load(first)
      advanceTimeBy(60_000)
      assertEquals(List(3) { "subscribe $first" }, subscriptionCalls(requests))
    }
}
