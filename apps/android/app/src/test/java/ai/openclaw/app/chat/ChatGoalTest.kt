package ai.openclaw.app.chat

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class ChatGoalTest {
  private val target = ChatSessionTarget("agent:main:main", "session", "main", null)
  private var saved: ChatGoal? = checkNotNull(goal("Publish the notes."))
  private var published: ChatGoal? = null
  private val writes = mutableListOf<JsonObject>()
  private var write: (JsonObject) -> String = { error("connection lost") }

  private fun goal(
    objective: String,
    status: String = "active",
  ) = parseChatGoal(
    chatControllerTestJson.parseToJsonElement("""{"id":"goal","objective":"$objective","status":"$status","createdAt":1000,"updatedAt":61000,"tokensUsed":184000,"tokenBudget":500000}"""),
  )

  private fun TestScope.changes() =
    ChatGoalChanges(
      scope = backgroundScope,
      request = { _, _, params ->
        writes += params
        chatControllerTestJson.parseToJsonElement(write(params)).jsonObject
      },
      readGoal = { saved },
      publish = { _, goal, _ -> published = goal },
    )

  private fun ChatGoalChanges.state() = bySession.value[target.sessionId]?.state

  @Test
  fun lostReplyIsCheckedWithoutWritingAgain() =
    runTest {
      val changes = changes()
      val edit = ChatGoalAction.Edit("Publish by noon.")
      changes.submit(target, "goal", edit)
      runCurrent()
      assertEquals(ChatGoalChangeState.Unconfirmed, changes.state())
      assertNull("An unconfirmed edit must not replace the saved goal", published)

      changes.check(target)
      runCurrent()
      assertEquals(ChatGoalChangeState.NotSaved, changes.state())
      assertEquals(1, writes.size)

      changes.submit(target, "goal", edit)
      runCurrent()
      assertEquals("The same edit keeps its operation", 1, writes.map { it["operationId"] }.distinct().size)
      saved = goal("Publish by noon.")
      changes.check(target)
      runCurrent()
      assertTrue(changes.bySession.value.isEmpty())
      assertEquals("Publish by noon.", published?.objective)
      assertEquals(2, writes.size)
    }

  @Test
  fun replayedReceiptShowsTheLiveGoalInsteadOfTheOldDecision() =
    runTest {
      val changes = changes()
      saved = goal("Publish the notes.", status = "blocked")
      write = { """{"operationId":${it["operationId"]},"goalId":"goal","action":"pause","status":"updated","replayed":true,"goal":{"id":"goal","objective":"old","status":"paused","createdAt":1,"updatedAt":2}}""" }
      changes.submit(target, "goal", ChatGoalAction.Pause)
      runCurrent()
      assertTrue(changes.bySession.value.isEmpty())
      assertEquals(ChatGoalStatus.Blocked, published?.status)
      assertEquals(
        "pause",
        writes
          .single()
          .getValue("action")
          .jsonPrimitive.content,
      )
    }
}
