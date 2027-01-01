package ai.openclaw.app.chat

import ai.openclaw.app.ui.chat.ChatTimelineItem
import ai.openclaw.app.ui.chat.buildTimeline
import ai.openclaw.app.ui.chat.prepareChatHistory
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
class ChatSubagentsTest {
  @Test
  fun childrenKeepTheirOwnStateAndOnlyTheSelectedOneIsStopped() =
    runTest {
      val stops = mutableListOf<String?>()
      val children =
        listOf(
          """"key":"agent:main:subagent:links","label":"Check links","status":"running","hasActiveRun":true,"activeRunIds":["run-links"],"startedAt":1""",
          """"key":"agent:main:subagent:cover","label":"Review cover","status":"done","hasActiveSubagentRun":true,"startedAt":2""",
          """"key":"agent:main:subagent:dates","label":"Check dates","status":"queued","subagentRunState":"active","startedAt":3""",
          """"key":"agent:main:subagent:titles","label":"Check titles","status":"done","lastRunId":"titles-done","startedAt":4,"runtimeMs":18000""",
          """"key":"agent:main:subagent:swarm","status":"running","swarmGroupId":"swarm:main:one","startedAt":5""",
        ).joinToString(",") { "{$it,\"spawnedBy\":\"agent:main:main\"}" }
      val controller =
        createChatController(cacheScope = { ChatCacheScope(gatewayId = "gateway-a", connectionGeneration = 1) }) { method, params ->
          when {
            method == "sessions.list" && params.orEmpty().contains("spawnedBy") -> {
              """{"sessions":[$children],"totalCount":5}"""
            }

            method == "sessions.abort" -> {
              stops += params
              "{}"
            }

            else -> {
              emptyChatGatewayResponse(method)
            }
          }
        }
      controller.prepareMainSessionKey("agent:main:main")
      controller.load("agent:main:main")
      advanceUntilIdle()
      assertNull(controller.subagents.value)

      controller.trackSubagents()
      advanceUntilIdle()
      val roster = checkNotNull(controller.subagents.value).children
      assertEquals(
        listOf("Check links" to ChatSubagentState.Working, "Review cover" to ChatSubagentState.Waiting, "Check dates" to ChatSubagentState.Queued, "Check titles" to ChatSubagentState.Done),
        roster.map { it.name to it.state },
      )
      assertEquals("titles-done", roster.last().runId)
      controller.stopSubagent(roster.last())
      val working = roster.first()
      val receipt = ChatSubagentCompletion("previous", working.key, "Review notes").subagent(working)
      assertEquals(ChatSubagent(working.key, "Review notes", ChatSubagentState.Done, "previous"), receipt)
      controller.stopSubagent(receipt)
      controller.stopSubagent(working.copy(runId = null))
      controller.stopSubagent(working)
      assertEquals(listOf("""{"key":"agent:main:subagent:links","runId":"run-links"}"""), stops)
    }

  @Test
  fun aReceiptKeepsEachChildAndTheWaitAboveTheReply() {
    val receipt =
      """{"content":[{"type":"subagent_completion"}],"subagentCompletions":[{"runId":"a","sessionKey":"agent:main:subagent:titles","label":"Check titles"},{"runId":"b","sessionKey":"agent:main:subagent:shots","label":"Check screenshots","outcome":"timeout"},{"runId":"","sessionKey":"broken"}]}"""
    val completions = parseChatSubagentCompletions(Json.parseToJsonElement(receipt).jsonObject)
    assertEquals(listOf(ChatSubagentState.Done, ChatSubagentState.TimedOut), completions.map { it.subagent(null).state })

    fun message(
      id: String,
      role: String,
      at: Long,
      text: String? = null,
    ) = ChatMessage(id, role, listOfNotNull(text?.let { ChatMessageContent(text = it) }), at)
    val history =
      listOf(
        message("ask", "user", 1_000, "Review the notes"),
        message("handoff", "assistant", 2_000, "I asked three helpers.").copy(phase = "commentary"),
        message("receipt", "assistant", 33_000).copy(completedSubagents = completions, continuation = "subagent"),
        message("reply", "assistant", 40_000, "The notes are ready."),
      )
    val items = prepareChatHistory(history, "main", "main").buildTimeline(0, emptyList(), null).items
    assertEquals("reply", (items[0] as ChatTimelineItem.Message).message.id)
    assertEquals(ChatTimelineItem.DelegationReceipt("receipt", completions, 31_000), items[1])

    val withoutWake = prepareChatHistory(history.map { it.copy(continuation = null) }, "main", "main").buildTimeline(0, emptyList(), null).items
    assertNull(withoutWake.filterIsInstance<ChatTimelineItem.DelegationReceipt>().single().waitedMs)
  }
}
