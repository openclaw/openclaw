package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.chat.ChatReplyTarget
import org.junit.Assert.assertEquals
import org.junit.Test

class ChatMessageActionsTest {
  @Test
  fun plainTextJoinsTextPartsAndIgnoresAttachments() {
    val content =
      listOf(
        ChatMessageContent(type = "text", text = "First paragraph"),
        ChatMessageContent(type = "image", fileName = "photo.png", base64 = "AAAA"),
        ChatMessageContent(type = "text", text = "Second paragraph"),
      )

    assertEquals("First paragraph\n\nSecond paragraph", chatMessagePlainText(content))
  }

  @Test
  fun passageQuotesEveryLineAboveTheDraftAndAWholeMessageOnlyKeepsItsId() {
    val passage = ChatReplyTarget("Agent *1*", "first\n\n    second", "entry", excerpt = true)
    assertEquals("> **Agent \\*1\\*:**\n> first\n>\n>     second\n\nWhy?", passage.messageFor("Why?"))
    assertEquals(null, passage.replyToId)

    val whole = ChatReplyTarget("You", "first", "entry", own = true)
    assertEquals("Why?", whole.messageFor("Why?"))
    assertEquals("entry", whole.replyToId)
    assertEquals("> **User:**\n> first\n\nWhy?", whole.copy(entryId = null).messageFor("Why?"))
  }
}
