package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatBrowserTab
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.chat.ChatToolActivity
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class ChatBrowserCardTest {
  @Test
  fun focusUrlPreservesGatewayMountAndExactSessionAndNodeIdentity() {
    assertEquals(
      "https://gateway.example.test:8443/openclaw/focus/browser?sessionKey=agent%3Aops%3Aproof%2Fone&target=node&profile=work%20browser&targetId=..&node=node%2Fone",
      chatBrowserUrl(
        "https://gateway.example.test:8443/openclaw?old=true#old",
        "agent:ops:proof/one",
        ChatBrowserTab("node", "node/one", "work browser", "..", "https://example.test", null),
      ),
    )
  }

  @Test
  fun steeringAReplyKeepsItsBrowserTabUnderThatReply() {
    val tab = ChatBrowserTab("host", null, "default", "tab-1", "https://example.test", null)
    val opened = ChatMessageContent(type = "toolResult", toolActivity = ChatToolActivity("call-1", "browser", null, null, false, browserTab = tab))

    fun message(
      id: String,
      role: String,
      runId: String?,
      steers: String? = null,
      content: ChatMessageContent = ChatMessageContent(type = "text", text = id),
    ) = ChatMessage(id, role, listOf(content), null, runId = runId, steerTargetRunId = steers)

    val start = listOf(message("ask", "user", "run-1"), message("result", "toolResult", "run-1", content = opened))
    val reply = message("reply", "assistant", "run-1")

    assertEquals(mapOf("reply" to tab), chatTurnBrowserTabs(start + message("steer", "user", null, steers = "run-1") + reply))
    assertEquals(emptyMap<String, ChatBrowserTab>(), chatTurnBrowserTabs(start + message("next", "user", "run-2") + reply.copy(runId = "run-2")))
  }
}
