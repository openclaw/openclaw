package ai.openclaw.app.chat

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
@OptIn(ExperimentalCoroutinesApi::class)
class ChatControllerReceivedHistoryTest {
  private val chat = "agent:main:one"
  private val other = "agent:main:two"

  private inner class Gateway(
    val namesKnownMessages: Boolean = true,
  ) {
    val messages = mutableMapOf(chat to listOf("a", "b"), other to listOf("x"))
    val sentInFull = mutableListOf<List<String>>()
    var wrongPosition = false
    var hold: CompletableDeferred<Unit>? = null

    fun history(raw: String): String {
      val request = chatControllerTestJson.parseToJsonElement(raw).jsonObject
      val listed = request["knownState"]?.jsonObject?.getValue("messages")
      val known = listed?.jsonArray?.map { it.jsonPrimitive.content }
      check(known == null || namesKnownMessages)
      val ids = messages.getValue(request.getValue("sessionKey").jsonPrimitive.content)
      sentInFull += ids.filter { known == null || it !in known }
      val rows =
        ids.map { id ->
          val position = known?.indexOf(id) ?: -1
          if (position < 0) """{"role":"assistant","content":"$id","__openclaw":{"id":"${id.first()}"}}""" else "${if (wrongPosition) 99 else position}"
        }
      val revision = if (known == null) "" else ""","stateRevision":{"messages":[${ids.joinToString(",") { "\"$it\"" }}]}"""
      return """{"sessionId":"physical","messages":[${rows.joinToString(",")}]$revision}"""
    }
  }

  private fun TestScope.open(gateway: Gateway): ChatController {
    val controller =
      backgroundScope.createChatController(gatewayAdvertisesCapability = { it == "chat-history-known-messages" && gateway.namesKnownMessages }) { method, raw ->
        if (method == "chat.history") {
          gateway.history(requireNotNull(raw)).also { gateway.hold?.await() }
        } else {
          emptyChatGatewayResponse(method)
        }
      }
    after { controller.load(chat) }
    return controller
  }

  private fun TestScope.after(action: () -> Unit) {
    action()
    runCurrent()
  }

  private fun ChatController.newMessage() = handleGatewayEvent("sessions.changed", """{"sessionKey":"$chat","agentId":"main","phase":"message"}""")

  private fun ChatController.shown() = messages.value.map { it.content.single().text }

  @Test
  fun receivedMessagesAreNotSentAgain() =
    runTest {
      val gateway = Gateway()
      val controller = open(gateway)
      assertEquals(listOf(listOf("a", "b")), gateway.sentInFull.distinct())

      gateway.messages[chat] = listOf("a", "b2", "c")
      gateway.sentInFull.clear()
      after { controller.newMessage() }
      assertEquals(listOf(listOf("b2", "c")), gateway.sentInFull)
      assertEquals(listOf("a", "b2", "c"), controller.shown())

      after { controller.load(other) }
      assertEquals(listOf("x"), controller.shown())
      for ((name, action) in listOf<Pair<String, () -> Unit>>(
        "reopened" to { controller.load(chat) },
        "reconnected" to {
          controller.onDisconnected("test")
          controller.refresh()
        },
      )) {
        gateway.sentInFull.clear()
        after(action)
        assertEquals(name, emptyList<String>(), gateway.sentInFull.also { check(it.isNotEmpty()) }.flatten())
        assertEquals(name, listOf("a", "b2", "c"), controller.shown())
      }
      gateway.sentInFull.clear()
      controller.clearGatewayCache("gateway-test") {}
      after { controller.newMessage() }
      assertEquals("after signing out", listOf("a", "b2", "c"), gateway.sentInFull.first())
    }

  @Test
  fun deletedChatIsForgottenEvenWhenAPageIsStillOnItsWay() =
    runTest {
      for (late in listOf(false, true)) {
        val gateway = Gateway()
        val controller = open(gateway)
        val arrives = CompletableDeferred<Unit>()
        if (late) {
          gateway.hold = arrives
          gateway.sentInFull.clear()
          after { controller.newMessage() }
          assertEquals("a page is on its way", 1, gateway.sentInFull.size)
        }
        after { controller.handleGatewayEvent("sessions.changed", """{"reason":"delete","sessionKey":"$chat","agentId":"main"}""") }
        gateway.hold = null
        after { arrives.complete(Unit) }
        gateway.sentInFull.clear()
        after { controller.load(chat) }
        assertEquals("page on its way: $late", listOf("a", "b"), gateway.sentInFull.first())
      }
    }

  @Test
  fun onlyTheLastPageIsKept() =
    runTest {
      val gateway = Gateway()
      val controller = open(gateway)
      for (page in listOf(listOf("c"), listOf("a", "c"))) {
        gateway.messages[chat] = page
        gateway.sentInFull.clear()
        after { controller.newMessage() }
      }
      assertEquals(listOf(listOf("a")), gateway.sentInFull)
      assertEquals(listOf("a", "c"), controller.shown())
    }

  @Test
  fun messagesAddedToAnOpenChatAreSentOnceMore() =
    runTest {
      val asked = mutableListOf<String>()
      val controller =
        backgroundScope.createChatController(gatewayAdvertisesCapability = { it == "chat-history-known-messages" }) { method, raw ->
          if (method != "chat.history") return@createChatController emptyChatGatewayResponse(method)
          val request = chatControllerTestJson.parseToJsonElement(requireNotNull(raw)).jsonObject
          val b = """{"role":"assistant","content":"b","__openclaw":{"id":"b"}}"""
          if ("cursor" in request) {
            return@createChatController """{"kind":"delta","messages":[{"sessionKey":"$chat","agentId":"main","message":$b}],"deltaCursor":"d2","sessionInfo":{"sessionId":"physical","activeLeafEntryId":"b"}}"""
          }
          if (request.getValue("sessionKey").jsonPrimitive.content == other) return@createChatController """{"sessionId":"other","messages":[]}"""
          val known = request.getValue("knownState").jsonObject.getValue("messages") as JsonArray
          asked += known.toString()
          when (known.size) {
            0 -> """{"sessionId":"physical","messages":[{"role":"assistant","content":"a","__openclaw":{"id":"a"}}],"deltaCursor":"d1","stateRevision":{"messages":["va"]}}"""
            1 -> """{"sessionId":"physical","messages":[0,$b],"deltaCursor":"d2","stateRevision":{"messages":["va","vb"]}}"""
            else -> """{"sessionId":"physical","messages":[0,1],"deltaCursor":"d2","stateRevision":{"messages":["va","vb"]}}"""
          }
        }
      after { controller.load(chat) }
      after { controller.newMessage() }
      assertEquals(listOf("a", "b"), controller.shown())

      asked.clear()
      repeat(2) {
        after { controller.load(other) }
        after { controller.load(chat) }
        assertEquals(listOf("a", "b"), controller.shown())
      }
      assertEquals(listOf("""["va"]""", """["va","vb"]"""), asked.distinct())
    }

  @Test
  fun unknownPositionLoadsTheWholePage() =
    runTest {
      val gateway = Gateway()
      val controller = open(gateway)
      gateway.wrongPosition = true
      for (sent in listOf(listOf(emptyList(), listOf("a", "b")), listOf(listOf("a", "b")))) {
        gateway.sentInFull.clear()
        after { controller.newMessage() }
        assertEquals(sent, gateway.sentInFull)
        assertEquals(listOf("a", "b"), controller.shown())
      }
    }

  @Test
  fun olderGatewayGetsThePlainRequest() =
    runTest {
      val gateway = Gateway(namesKnownMessages = false)
      val controller = open(gateway)
      after { controller.newMessage() }
      assertEquals(setOf(listOf("a", "b")), gateway.sentInFull.toSet())
      assertEquals(listOf("a", "b"), controller.shown())
    }
}
