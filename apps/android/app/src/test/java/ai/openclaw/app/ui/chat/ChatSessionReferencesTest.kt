package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatSessionEntry
import androidx.compose.foundation.layout.Column
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.UriHandler
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performFirstLinkClick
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
    assertEquals("rel", sessionReferenceQuery("`a` #rel"))
    assertEquals("rel", sessionReferenceQuery("``a ` b`` #rel"))
    assertEquals("rel", sessionReferenceQuery("a \\` b #rel"))
    assertEquals("rel", sessionReferenceQuery("```sh\nprintf '```'\n```\nsee #rel"))
    assertEquals("rel", sessionReferenceQuery("~~~\na ` b\n~~~\nsee #rel"))
    assertEquals("v2.1 notes ", sessionReferenceQuery("#v2.1 notes "))
    for (draft in listOf("#123", "#12 foo", "is it #123?", "(see #release)", "see #release. Then", "# Heading", "C#", "\\#rel", "https://example.com/#rel", "/new #rel", "#rel\n", "Use `text #rel", "A \\` then `code #rel", "``a ` #rel", "```\n`a` #rel", "```\n#rel", "~~~sh\n#rel", "```sh\nprintf '```'\n#rel", "[#rel](/chat?session=a)")) {
      assertNull(draft, sessionReferenceQuery(draft))
    }
  }

  @Test
  fun hashBeforeTheCursorSearchesAndKeepsTheRest() {
    for (rest in listOf(" and tell me why", "and tell me why", "\nThen")) {
      val field = TextFieldValue("compare #rel$rest", TextRange(12))
      assertEquals(rest, "rel", field.sessionReferenceQuery())
      val linked = field.withSessionReference("rel", "[Release](/chat?session=a) ")
      assertEquals("compare [Release](/chat?session=a) $rest", linked.text)
      assertEquals(TextRange(linked.text.length - rest.length), linked.selection)
    }
    assertNull(TextFieldValue("compare with #rel", TextRange(8)).sessionReferenceQuery())
    assertNull(TextFieldValue("see #rel", TextRange(4, 8)).sessionReferenceQuery())
    assertNull(TextFieldValue("fix #123", TextRange(5)).sessionReferenceQuery())
  }

  @Test
  fun listsMatchingTitlesWithTheExactOneFirst() {
    val sessions =
      listOf(
        ChatSessionEntry("agent:main:current", 5, displayName = "Release now"),
        ChatSessionEntry("agent:main:subagent:run", 5, displayName = "Release run"),
        ChatSessionEntry("discord:release", 5, displayName = "Release chat"),
        ChatSessionEntry("agent:main:release", 4, displayName = "Groceries"),
        ChatSessionEntry("agent:main:notes", 3, displayName = "Release notes"),
        ChatSessionEntry("agent:main:exact", 1, displayName = "Release"),
        ChatSessionEntry("agent:main:notes", 2, displayName = "Old release notes"),
      )
    val found = matchingSessionReferences(sessions, "agent:main:current", "release ") { it.displayName.orEmpty() }
    assertEquals(listOf("Release", "Release notes"), found.map { it.displayName })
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
  fun readsTheSessionOutOfItsLink() {
    for (key in listOf("agent:main:dashboard:a-b", "agent:work:discord:android", "agent:main:a&c")) {
      assertEquals(key, sessionReferenceKey(sessionReferenceLink("Plan", key, "/ui").substringAfter("](").substringBeforeLast(")")))
    }
    for (link in listOf("https://example.com/chat?session=a", "/chat/main/plan", "/settings?session=a", "/chat?session=", "/chat?session=%zz", "/chat?session=discord:android", "javascript:alert(1)", "")) {
      assertNull(link, sessionReferenceKey(link))
    }
    assertEquals("agent:main:a", sessionReferenceKey("/team/chat?session=agent:main:a", "/team/"))
    assertNull(sessionReferenceKey("/other/chat?session=agent:main:a", "/team"))
  }

  @Test
  fun tappedSessionLinkOpensInTheAppAndOthersInTheBrowser() {
    val opened = mutableListOf<String>()
    val browser =
      object : UriHandler {
        override fun openUri(uri: String) {
          opened += "browser $uri"
        }
      }
    composeRule.setContent {
      CompositionLocalProvider(LocalUriHandler provides sessionLinkUriHandler(browser) { opened += "app $it" }) {
        Column {
          ChatMarkdown("See [Plan](/chat?session=agent:main:a)", Color.White)
          ChatMarkdown("Read [Docs](https://example.com/)", Color.White)
        }
      }
    }
    composeRule.onNodeWithText("See Plan").performFirstLinkClick()
    composeRule.onNodeWithText("Read Docs").performFirstLinkClick()
    composeRule.runOnIdle { assertEquals(listOf("app /chat?session=agent:main:a", "browser https://example.com/"), opened) }
  }

  @Test
  fun replacedDraftPutsTheCaretAtItsEndUnlessPlaced() {
    var draft by mutableStateOf("")
    val state = mutableStateOf(TextFieldValue())
    lateinit var field: TextFieldValue
    lateinit var update: (TextFieldValue) -> Unit
    composeRule.setContent {
      ChatTextFieldValueAdapter(draft, { draft = it }, PhysicalChatSendKeyHandler(), state) { value, onChange ->
        field = value
        update = onChange
      }
    }
    composeRule.runOnIdle { update(TextFieldValue("see #rel", TextRange(8))) }
    composeRule.runOnIdle { draft = "see [Release checklist](/chat?session=a) " }
    composeRule.runOnIdle { assertEquals(TextRange(draft.length), field.selection) }
    composeRule.runOnIdle { update(field.copy(selection = TextRange(3))) }
    composeRule.runOnIdle { assertEquals(TextRange(3), field.selection) }
    composeRule.runOnIdle {
      state.value = TextFieldValue("see [Plan](/chat?session=b) too", TextRange(28))
      draft = state.value.text
    }
    composeRule.runOnIdle { assertEquals(TextRange(28), field.selection) }
  }
}
