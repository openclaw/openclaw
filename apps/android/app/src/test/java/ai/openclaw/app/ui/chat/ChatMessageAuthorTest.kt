package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.chat.ChatMessageOrigin
import ai.openclaw.app.chat.chatMessagePeers
import ai.openclaw.app.chat.parseChatMessageOrigin
import ai.openclaw.app.chat.parseChatMessageSender
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Test

class ChatMessageAuthorTest {
  @Test
  fun onlyTheVerifiedProfileIsTheReader() {
    val messages =
      listOf(
        request("mine", """{"senderLabel":"Alex","__openclaw":{"senderId":"me","senderIdentity":{"type":"profile","id":"me"}}}"""),
        request("namesake", """{"senderLabel":"Alex","__openclaw":{"senderId":"other","senderIdentity":{"type":"profile","id":"other"}}}"""),
        request("slack", """{"__openclaw":{"senderId":"me","senderName":"Sam","senderIdentity":{"type":"remote","id":"me"},"transport":{"channel":"slack"}}}"""),
        request("unknown", "{}"),
      )
    val peers = chatMessagePeers(messages, "me", viewerOwnsChat = true)
    assertEquals(mapOf("namesake" to "Alex", "slack" to "Sam", "unknown" to null), peers.mapValues { it.value.name })
    assertEquals("slack", peers.getValue("slack").channel)
    assertEquals(3, peers.values.distinctBy { it.key }.size)
    val unattributed = listOf(messages.first(), messages.last())
    assertEquals(setOf("unknown"), chatMessagePeers(unattributed, "me", viewerOwnsChat = false).keys)
    assertEquals(emptySet<String>(), chatMessagePeers(unattributed, "me", viewerOwnsChat = true).keys)

    assertEquals(emptySet<String>(), chatMessagePeers(messages.take(1) + messages.last(), null, viewerOwnsChat = true).keys)
    assertEquals(setOf("mine", "unknown"), chatMessagePeers(messages.take(1) + messages.last(), null, viewerOwnsChat = false).keys)

    val legacy = listOf("a", "b").map { request(it, """{"senderLabel":"Alex (Slack)"}""") }
    val labels = chatMessagePeers(legacy, null, viewerOwnsChat = true).values
    assertEquals(listOf("Alex (Slack)", "Alex (Slack)"), labels.map { it.name })
    assertEquals(2, labels.distinctBy { it.key }.size)
  }

  @Test
  fun incomingMessagesShareASourceOnlyWithinTheSameChat() {
    fun forwarded(
      id: String,
      session: String,
    ) = message(id, "assistant").copy(
      origin = origin("""{"provenance":{"kind":"inter_session","sourceTool":"sessions_send"},"senderSession":{"sessionKey":"$session","agentId":"main","label":"Cover photo"}}"""),
    )
    val unlabeled = origin("""{"provenance":{"kind":"inter_session","sourceTool":"sessions_send","sourceSessionKey":"agent:main:cover"}}""")
    assertEquals(ChatMessageOrigin(sessionKey = "agent:main:cover", agentId = "main"), unlabeled)
    val scheduled = origin("""{"openclawAutomation":{"kind":"cron","jobId":"weekly","runId":"run"}}""")
    assertEquals(ChatMessageOrigin(automation = true, jobId = "weekly"), scheduled)
    val trigger = "agent:main:cron:weekly:trigger"
    assertEquals(ChatMessageOrigin(sessionKey = trigger, agentId = "main", jobId = "weekly"), origin("""{"senderSession":{"sessionKey":"$trigger"}}"""))
    val history =
      listOf(message("ask", "user"), forwarded("first", "agent:main:a"), forwarded("second", "agent:main:a"), forwarded("namesake", "agent:main:b")) +
        listOf("run-1", "run-2").map { message(it, "assistant").copy(origin = scheduled) }
    val items = prepareChatHistory(history, "main", "main").buildTimeline(0, emptyList(), null).items.asReversed()
    assertEquals(
      listOf("ask", "first+second", "namesake", "run-1", "run-2"),
      items.map { item -> if (item is ChatTimelineItem.IncomingMessages) item.messages.joinToString("+") { it.message.id } else (item as ChatTimelineItem.Message).message.id },
    )
    assertEquals("message:first", chatTimelineItemKey(items[1]))
  }

  private fun origin(json: String) = parseChatMessageOrigin(Json.parseToJsonElement(json).jsonObject, "assistant")

  private fun request(
    id: String,
    json: String,
  ) = message(id, "user").copy(sender = parseChatMessageSender(Json.parseToJsonElement(json).jsonObject, "user"))

  private fun message(
    id: String,
    role: String,
  ) = ChatMessage(id, role, listOf(ChatMessageContent(text = id)), null)
}
