package ai.openclaw.app.wear

import ai.openclaw.app.voice.RealtimeAgentConsult
import ai.openclaw.app.voice.RealtimeAgentSession
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Test

class WearRealtimeTalkProgressTest {
  @Test
  fun `every state combination maps to exactly one watch status`() {
    val rows =
      """
      connecting output consult reply question status
      -          -      -       -     -        Listening
      -          -      -       -     question Thinking
      -          -      -       reply -        Thinking
      -          -      -       reply question Thinking
      -          -      consult -     -        Thinking
      -          -      consult -     question Thinking
      -          -      consult reply -        Thinking
      -          -      consult reply question Thinking
      -          output -       -     -        Speaking
      -          output -       -     question Speaking
      -          output -       reply -        Speaking
      -          output -       reply question Speaking
      -          output consult -     -        Speaking
      -          output consult -     question Speaking
      -          output consult reply -        Speaking
      -          output consult reply question Speaking
      connecting -      -       -     -        Connecting
      connecting -      -       -     question Connecting
      connecting -      -       reply -        Connecting
      connecting -      -       reply question Connecting
      connecting -      consult -     -        Connecting
      connecting -      consult -     question Connecting
      connecting -      consult reply -        Connecting
      connecting -      consult reply question Connecting
      connecting output -       -     -        Connecting
      connecting output -       -     question Connecting
      connecting output -       reply -        Connecting
      connecting output -       reply question Connecting
      connecting output consult -     -        Connecting
      connecting output consult -     question Connecting
      connecting output consult reply -        Connecting
      connecting output consult reply question Connecting
      """.trimIndent().lines().drop(1).map { it.trim().split(Regex("\\s+")) }
    assertEquals("The table lists every combination once", 32, rows.map { it.dropLast(1) }.toSet().size)

    val consult = consult("call-1")
    for (row in rows) {
      val progress =
        WearRealtimeTalkProgress(
          connecting = row[0] != "-",
          outputActive = row[1] != "-",
          openConsults = if (row[2] != "-") setOf(consult) else emptySet(),
          replyPending = row[3] != "-",
          questionPending = row[4] != "-",
        )
      val expected = ActiveTalkState.valueOf(row[5])
      assertEquals(row.toString(), expected, deriveWatchStatus(progress))
      assertEquals(
        "$row: bookkeeping that is not shown",
        expected,
        deriveWatchStatus(
          progress.copy(
            answeringConsults = progress.openConsults,
            callIdsAwaitingQuestion = setOf("call-1", "call-2"),
            settledCallIdsAwaitingQuestion = setOf("call-1"),
          ),
        ),
      )
    }
  }

  @Test
  fun `a question and its consult pair up in either order`() {
    val questionFirst = WearRealtimeTalkProgress().userTurnFinished()
    assertEquals(ActiveTalkState.Thinking, deriveWatchStatus(questionFirst))
    assertEquals(WearRealtimeTalkProgress(), questionFirst.consultCalled("call-1", forced = false))

    val consultFirst = WearRealtimeTalkProgress().consultCalled("call-1", forced = false)
    assertEquals(ActiveTalkState.Listening, deriveWatchStatus(consultFirst))
    assertEquals(WearRealtimeTalkProgress(), consultFirst.userTurnFinished())
  }

  @Test
  fun `a question after an already paired consult is a new question`() {
    val paired = WearRealtimeTalkProgress().consultCalled("call-1", forced = false).userTurnFinished()

    assertEquals(WearRealtimeTalkProgress(questionPending = true), paired.userTurnFinished())
  }

  @Test
  fun `a consult still waits for its question after it has closed`() {
    val consult = consult("call-1")
    val closed =
      WearRealtimeTalkProgress()
        .consultOpened(consult)
        .consultCalled("call-1", forced = false)
        .consultClosed(consult)

    assertEquals(WearRealtimeTalkProgress(), closed.userTurnFinished())
  }

  @Test
  fun `a consult the Gateway forced from a transcript waits for no other transcript`() {
    val questionFirst = WearRealtimeTalkProgress().userTurnFinished().consultCalled("call-1", forced = true)
    assertEquals(WearRealtimeTalkProgress(), questionFirst)

    val heardDuringOutput =
      WearRealtimeTalkProgress()
        .outputQueued()
        .userTurnFinished()
        .consultCalled("call-1", forced = true)
        .outputDrained()
    assertEquals(WearRealtimeTalkProgress(), heardDuringOutput)
    assertEquals(WearRealtimeTalkProgress(questionPending = true), heardDuringOutput.userTurnFinished())
  }

  @Test
  fun `words heard before the current output are not a new question`() {
    val speaking = WearRealtimeTalkProgress().outputQueued()

    assertSame(speaking, speaking.userTurnFinished())
    assertEquals(ActiveTalkState.Listening, deriveWatchStatus(speaking.userTurnFinished().outputDrained()))
  }

  @Test
  fun `the wait for a transcript ends only for the call an event names`() {
    val first = consult("call-1")
    val second = consult("call-2")
    val both = setOf("call-1", "call-2")
    val waiting =
      WearRealtimeTalkProgress()
        .consultOpened(first)
        .consultCalled("call-1", forced = false)
        .consultOpened(second)
        .consultCalled("call-2", forced = false)

    assertEquals(both, waiting.callIdsAwaitingQuestion)
    assertEquals(setOf("call-2"), waiting.consultAnswerSubmitting(first).consultResultDelivered("call-1").callIdsAwaitingQuestion)
    assertEquals(setOf("call-2"), waiting.consultCancelled("call-1").callIdsAwaitingQuestion)
    assertEquals(setOf("call-1"), waiting.consultCancelled("call-2").callIdsAwaitingQuestion)
    assertEquals(both, waiting.consultClosed(first).callIdsAwaitingQuestion)
    assertEquals(both, waiting.outputCleared(turnCancelled = false).callIdsAwaitingQuestion)
    assertEquals(both, waiting.outputQueued().outputDrained().callIdsAwaitingQuestion)
    assertEquals(both, waiting.replyEnded().callIdsAwaitingQuestion)
    assertEquals(emptySet<String>(), waiting.outputCleared(turnCancelled = true).callIdsAwaitingQuestion)
    assertEquals(emptySet<String>(), waiting.relayReady().callIdsAwaitingQuestion)
  }

  @Test
  fun `a final transcript goes to the call that has waited longest`() {
    val first = consult("call-1")
    val second = consult("call-2")
    val oneHeard =
      WearRealtimeTalkProgress()
        .consultOpened(first)
        .consultCalled("call-1", forced = false)
        .consultOpened(second)
        .consultCalled("call-2", forced = false)
        .userTurnFinished()

    assertEquals(setOf("call-2"), oneHeard.callIdsAwaitingQuestion)
    assertEquals(setOf("call-2"), oneHeard.consultAnswerSubmitting(first).consultResultDelivered("call-1").callIdsAwaitingQuestion)
    assertEquals(emptySet<String>(), oneHeard.userTurnFinished().callIdsAwaitingQuestion)
    assertEquals(false, oneHeard.userTurnFinished().questionPending)
  }

  @Test
  fun `a delivered result leaves the late transcript of another open consult expected`() {
    val first = consult("call-1")
    val second = consult("call-2")
    val secondFailed =
      WearRealtimeTalkProgress()
        .userTurnFinished()
        .consultOpened(first)
        .consultCalled("call-1", forced = false)
        .consultOpened(second)
        .consultCalled("call-2", forced = false)
        .consultAnswerSubmitting(first)
        .consultResultDelivered("call-1")
        .outputQueued()
        .outputDrained()
        .userTurnFinished()
        .consultClosed(second)

    assertEquals(WearRealtimeTalkProgress(), secondFailed)
  }

  @Test
  fun `an accepted result without an answer ends the wait for the transcript with the reply that follows`() {
    val first = consult("call-1")
    val second = consult("call-2")
    val both = setOf("call-1", "call-2")
    val settled =
      WearRealtimeTalkProgress()
        .consultOpened(first)
        .consultCalled("call-1", forced = false)
        .consultOpened(second)
        .consultCalled("call-2", forced = false)
        .consultResultDelivered("call-1")
        .consultClosed(first)
    val onlySecond = WearRealtimeTalkProgress(openConsults = setOf(second), callIdsAwaitingQuestion = setOf("call-2"))

    assertEquals(both, settled.callIdsAwaitingQuestion)
    assertEquals(both, settled.outputQueued().outputDrained().callIdsAwaitingQuestion)
    assertEquals(onlySecond, settled.userTurnFinished())
    assertEquals(onlySecond, settled.replyEnded())
    assertEquals(onlySecond, settled.outputQueued().replyEnded().outputDrained())
    assertEquals(onlySecond, settled.outputCleared(turnCancelled = false))
    assertEquals(onlySecond, settled.consultCancelled("call-1"))
    assertEquals(WearRealtimeTalkProgress(openConsults = setOf(second)), settled.relayReady())
    assertEquals(WearRealtimeTalkProgress(), settled.outputCleared(turnCancelled = true))
  }

  @Test
  fun `output answers the question and the awaited reply`() {
    val waiting = WearRealtimeTalkProgress(replyPending = true, questionPending = true)

    assertEquals(WearRealtimeTalkProgress(outputActive = true), waiting.outputQueued())
    assertEquals(WearRealtimeTalkProgress(), waiting.outputQueued().outputDrained())
  }

  @Test
  fun `the end of a reply turn ends only the wait for that reply`() {
    val consult = consult("call-1")
    val waiting = WearRealtimeTalkProgress(replyPending = true, questionPending = true).consultOpened(consult)

    assertEquals(waiting.copy(replyPending = false), waiting.replyEnded())
    assertEquals(ActiveTalkState.Listening, deriveWatchStatus(WearRealtimeTalkProgress(replyPending = true).replyEnded()))
  }

  @Test
  fun `only a consult that announced an answer starts the wait for a reply`() {
    val consult = consult("call-1")
    val open = WearRealtimeTalkProgress().consultOpened(consult)
    val answering = open.consultAnswerSubmitting(consult)

    assertSame(open, open.consultResultDelivered("call-1"))
    assertSame(answering, answering.consultResultDelivered("call-2"))
    assertEquals(
      WearRealtimeTalkProgress(replyPending = true),
      answering.consultResultDelivered("call-1"),
    )
  }

  @Test
  fun `a cancelled or closed consult can no longer announce or deliver an answer`() {
    val consult = consult("call-1")
    val open = WearRealtimeTalkProgress().consultOpened(consult)

    for (ended in listOf(open.consultCancelled("call-1"), open.consultClosed(consult), open.outputCleared(turnCancelled = true))) {
      assertEquals(WearRealtimeTalkProgress(), ended)
      val late = ended.consultAnswerSubmitting(consult).consultResultDelivered("call-1").consultClosed(consult)
      assertEquals(WearRealtimeTalkProgress(), late)
    }
  }

  @Test
  fun `ending one consult leaves the others open`() {
    val first = consult("call-1")
    val second = consult("call-2")
    val both = WearRealtimeTalkProgress().consultOpened(first).consultOpened(second).consultAnswerSubmitting(second)
    val onlySecond = WearRealtimeTalkProgress(openConsults = setOf(second), answeringConsults = setOf(second))

    assertEquals(onlySecond, both.consultCancelled("call-1"))
    assertEquals(onlySecond, both.consultClosed(first))
    assertEquals(ActiveTalkState.Thinking, deriveWatchStatus(both.consultClosed(first)))
    assertEquals(both, both.outputCleared(turnCancelled = false))
  }

  @Test
  fun `the late close of an old consult does not close a newer one with the same call id`() {
    val old = consult("call-1")
    val newer = consult("call-1")
    val progress =
      WearRealtimeTalkProgress()
        .consultOpened(old)
        .consultCancelled("call-1")
        .consultOpened(newer)
        .consultClosed(old)

    assertEquals(WearRealtimeTalkProgress(openConsults = setOf(newer)), progress)
    assertEquals(ActiveTalkState.Thinking, deriveWatchStatus(progress))
  }

  @Test
  fun `a barge-in ends the waits but not the running consults`() {
    val consult = consult("call-1")
    val waiting = WearRealtimeTalkProgress(replyPending = true, questionPending = true)

    assertEquals(WearRealtimeTalkProgress(), waiting.outputCleared(turnCancelled = false))
    assertEquals(
      ActiveTalkState.Thinking,
      deriveWatchStatus(waiting.consultOpened(consult).outputCleared(turnCancelled = false)),
    )
    assertEquals(
      ActiveTalkState.Listening,
      deriveWatchStatus(waiting.consultOpened(consult).outputCleared(turnCancelled = true)),
    )
  }

  private fun consult(id: String): RealtimeAgentConsult =
    object : RealtimeAgentConsult {
      override val callId = id
      override val session = RealtimeAgentSession("relay-1", "session-1")
    }
}
