package ai.openclaw.app.chat

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class ChatSuggestionsTest {
  private val target = ChatSessionTarget("agent:main:main", "session", "main", null)

  private fun json(value: String): JsonObject = chatControllerTestJson.parseToJsonElement(value).jsonObject

  private fun suggestion(
    id: String,
    createdAt: Int,
    state: String = "pending",
  ) = """{"id":"$id","sessionKey":"agent:main:main","agentId":"main","author":{"id":"a","label":"Teammate A"},"text":"$id text","createdAt":$createdAt,"state":"$state"}"""

  @Test
  fun eachSuggestionIsDecidedOnceAndALostReplyIsReadBack() =
    runTest {
      val listed = mutableListOf(suggestion("second", 2), suggestion("first", 1))
      val decisions = mutableListOf<String>()
      var reply = CompletableDeferred<String>()
      val suggestions =
        ChatSuggestions(backgroundScope) { _, method, params ->
          if (method == "session.suggestions.list") {
            json("""{"role":"owner","suggestions":[${listed.joinToString()}]}""")
          } else {
            decisions += params.getValue("id").jsonPrimitive.content + ":" + params.getValue("resolution").jsonPrimitive.content
            json(reply.await())
          }
        }
      suggestions.show(target)
      runCurrent()
      val first =
        suggestions.state.value.pending
          .first()
      assertEquals("first", first.id)

      val accepted = mutableListOf<String>()
      suggestions.resolve(target, first, ChatSuggestionResolution.Edit) { accepted += it.text }
      suggestions.resolve(target, first, ChatSuggestionResolution.Send) { accepted += it.text }
      runCurrent()
      assertEquals(listOf("first:edit"), decisions)
      reply.complete("""{"suggestion":${suggestion("first", 1, "accepted")}}""")
      runCurrent()
      assertEquals(listOf("first text"), accepted)
      listed.removeAt(1)

      reply = CompletableDeferred()
      suggestions.resolve(
        target,
        suggestions.state.value.pending
          .single(),
        ChatSuggestionResolution.Send,
      ) { accepted += it.text }
      runCurrent()
      listed.clear()
      reply.completeExceptionally(IllegalStateException("connection lost"))
      runCurrent()
      assertTrue(
        suggestions.state.value.pending
          .isEmpty(),
      )
      assertEquals("A lost reply is read back, never sent again", listOf("first:edit", "second:send"), decisions)
      assertEquals(listOf("first text"), accepted)
    }

  @Test
  fun aLostReplyIsNotSentTwiceButTheSameTextCanBeSuggestedAgain() =
    runTest {
      val stored = mutableListOf(suggestion("old", 1, "dismissed"))
      var online = true
      val suggestions =
        ChatSuggestions(backgroundScope) { _, method, _ ->
          check(online) { "connection lost" }
          if (method == "session.suggestions.add") {
            stored += suggestion("new${stored.size}", 2).replace("new${stored.size} text", "old text")
            online = stored.size > 2
            check(online) { "connection lost" }
          }
          json("""{"suggestion":${stored.last()},"suggestions":[${stored.joinToString()}]}""")
        }
      suggestions.show(target)
      runCurrent()
      assertFalse(suggestions.add(target, "old text"))
      assertFalse(suggestions.add(target, "old text"))
      online = true
      assertTrue(suggestions.add(target, "old text"))
      assertEquals(2, stored.size)
      assertFalse(suggestions.state.value.failed)
      assertTrue(suggestions.add(target, "old text"))
      assertEquals("Suggesting the same text on purpose adds a second one", 3, stored.size)
    }

  @Test
  fun refusedSuggestionStaysWithItsAuthorAndAccessNeverFallsBackToSending() =
    runTest {
      val suggestions = ChatSuggestions(backgroundScope) { _, method, _ -> if (method == "session.suggestions.list") json("""{"suggestions":[]}""") else error("refused") }
      suggestions.show(target)
      runCurrent()
      assertFalse(suggestions.add(target, "Check the links"))
      assertTrue(suggestions.state.value.failed)

      val row = ChatSessionEntry(key = "agent:main:main", updatedAtMs = 1)
      assertEquals(ChatDraftAccess.Send, row.draftAccess())
      assertEquals(ChatDraftAccess.Suggest, row.copy(sharingRole = "viewer", visibility = "suggest").draftAccess())
      assertEquals(ChatDraftAccess.Read, row.copy(sharingRole = "viewer", visibility = "suggest", invitedAccess = "read").draftAccess())
      assertEquals(ChatDraftAccess.Suggest, row.copy(sharingRole = "member", visibility = "shared", invitedAccess = "suggest").draftAccess())
      assertFalse(row.copy(sharingRole = "member", visibility = "shared").canDecideSuggestions())
    }
}
