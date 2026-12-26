package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatSessionEntry
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class ChatSessionReferencesTest {
  @get:Rule
  val composeRule = createComposeRule()

  @Test
  fun hashAtTheEndOfTheDraftSearchesSessions() {
    assertEquals("", sessionReferenceQuery("#"))
    assertEquals("rel", sessionReferenceQuery("see #rel"))
    assertEquals("release check", sessionReferenceQuery("(#release check"))
    assertEquals("v2.1 notes ", sessionReferenceQuery("#v2.1 notes "))
    for (draft in listOf("#123", "#12 foo", "is it #123?", "(see #release)", "see #release. Then", "# Heading", "C#", "\\#rel", "https://example.com/#rel", "/new #rel", "#rel\n", "[#rel](/chat?session=a)")) {
      assertNull(draft, sessionReferenceQuery(draft))
    }
  }

  @Test
  fun listsMatchingTitlesWithTheExactOneFirst() {
    val sessions =
      listOf(
        ChatSessionEntry("agent:main:current", 5, displayName = "Release now"),
        ChatSessionEntry("agent:main:subagent:run", 5, displayName = "Release run"),
        ChatSessionEntry("agent:main:release", 4, displayName = "Groceries"),
        ChatSessionEntry("agent:main:notes", 3, displayName = "Release notes"),
        ChatSessionEntry("agent:main:exact", 1, displayName = "Release"),
        ChatSessionEntry("agent:main:notes", 3, displayName = "Release notes"),
      )
    val found = matchingSessionReferences(sessions, "agent:main:current", "release ") { it.displayName.orEmpty() }
    assertEquals(listOf("agent:main:exact", "agent:main:notes"), found.map { it.key })
  }

  @Test
  fun linkMatchesTheWebComposer() {
    assertEquals(
      "[Release checklist](/chat?session=agent:main:dashboard:a) ",
      sessionReferenceLink("Release checklist", "agent:main:dashboard:a", ""),
    )
    assertEquals(
      "[Fix &#91;UI\\] \\#4](/ui/chat?session=agent:main:a%26b) ",
      sessionReferenceLink("Fix [UI] #4", "agent:main:a&b", "/ui/"),
    )
  }

  @Test
  fun replacedDraftPutsTheCaretAtItsEnd() {
    var draft by mutableStateOf("")
    lateinit var field: TextFieldValue
    lateinit var update: (TextFieldValue) -> Unit
    composeRule.setContent {
      ChatTextFieldValueAdapter(draft, { draft = it }, PhysicalChatSendKeyHandler()) { value, onChange ->
        field = value
        update = onChange
      }
    }
    composeRule.runOnIdle { update(TextFieldValue("see #rel", TextRange(8))) }
    composeRule.runOnIdle { draft = "see [Release checklist](/chat?session=a) " }
    composeRule.runOnIdle { assertEquals(TextRange(draft.length), field.selection) }
    composeRule.runOnIdle { update(field.copy(selection = TextRange(3))) }
    composeRule.runOnIdle { assertEquals(TextRange(3), field.selection) }
  }
}
