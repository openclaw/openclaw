package ai.openclaw.app.chat

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ChatHumanMentionsTest {
  @Test
  fun editsMoveAMentionOrDropItWithoutGuessing() {
    val text = "Ask @Sam about it"
    val sam = listOf(ChatHumanMention("sam-1", 4, 8))

    assertEquals(listOf(ChatHumanMention("sam-1", 11, 15)), sam.afterEdit(text, "Please Ask @Sam about it"))
    assertEquals(sam, sam.afterEdit(text, "Ask @Sam later"))
    assertEquals(emptyList<ChatHumanMention>(), sam.afterEdit(text, "Ask @Samson about it"))
    val erased = sam.afterEdit(text, "Ask  about it")
    assertEquals("Typing the name again stays plain text", emptyList<ChatHumanMention>(), erased.afterEdit("Ask  about it", text))
    assertEquals(listOf(ChatHumanMention("sam-1", 2, 6)), listOf(ChatHumanMention("sam-1", 4, 8)).afterTrim("  a @Sam "))
  }

  @Test
  fun suggestionsFollowOnlyAFreshNameAtTheEnd() {
    assertEquals("", chatMentionQuery("Ask @", emptyList()))
    assertEquals("Te", chatMentionQuery("Ask @Te", emptyList()))
    assertNull(chatMentionQuery("mail a@te", emptyList()))
    assertNull(chatMentionQuery("Ask @Te now", emptyList()))
    assertNull(chatMentionQuery("Ask @Sam", listOf(ChatHumanMention("sam-1", 4, 8))))
  }
}
