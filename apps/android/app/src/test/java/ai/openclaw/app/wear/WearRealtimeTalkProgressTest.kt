package ai.openclaw.app.wear

import ai.openclaw.app.voice.RealtimeAgentConsult
import ai.openclaw.app.voice.RealtimeAgentSession
import org.junit.Assert.assertEquals
import org.junit.Test

class WearRealtimeTalkProgressTest {
  @Test
  fun `every state combination maps to exactly one watch status`() {
    val rows =
      """
      connecting output consult reply status
      -          -      -       -     Listening
      -          -      -       reply Thinking
      -          -      consult -     Thinking
      -          -      consult reply Thinking
      -          output -       -     Speaking
      -          output -       reply Speaking
      -          output consult -     Speaking
      -          output consult reply Speaking
      connecting -      -       -     Connecting
      connecting -      -       reply Connecting
      connecting -      consult -     Connecting
      connecting -      consult reply Connecting
      connecting output -       -     Connecting
      connecting output -       reply Connecting
      connecting output consult -     Connecting
      connecting output consult reply Connecting
      """.trimIndent().lines().drop(1).map { it.trim().split(Regex("\\s+")) }
    assertEquals("The table lists every combination once", 16, rows.map { it.dropLast(1) }.toSet().size)

    val consult = consult("call-1")
    for (row in rows) {
      val progress =
        WearRealtimeTalkProgress(
          connecting = row[0] != "-",
          outputState = if (row[1] != "-") WearRealtimeOutputState.Playing else WearRealtimeOutputState.Idle,
          openConsults = if (row[2] != "-") setOf(consult) else emptySet(),
          pendingReply = WearRealtimeReply.Admitted(null).takeIf { row[3] != "-" },
        )
      val expected = ActiveTalkState.valueOf(row[4])
      assertEquals(row.toString(), expected, deriveWatchStatus(progress))
      assertEquals(
        "$row: bookkeeping that is not shown",
        expected,
        deriveWatchStatus(progress.copy(answeringConsults = progress.openConsults)),
      )
    }
  }

  @Test
  fun `output answers the awaited reply`() {
    val waiting = WearRealtimeTalkProgress(pendingReply = WearRealtimeReply.Admitted(null))

    assertEquals(WearRealtimeTalkProgress(outputState = WearRealtimeOutputState.Playing), waiting.outputQueued())
    assertEquals(WearRealtimeTalkProgress(), waiting.outputQueued().outputDrained())
    assertEquals(ActiveTalkState.Listening, deriveWatchStatus(waiting.copy(pendingReply = WearRealtimeReply.Admitted("turn-a")).outputQueued("turn-b").outputDrained()))
  }

  @Test
  fun `playing output retains only a distinct identified transcript`() {
    val playing = WearRealtimeTalkProgress().outputQueued("turn-a")
    for (turnId in listOf(null, "turn-a")) {
      assertEquals(playing, playing.userTranscriptFinalized(turnId))
    }
    assertEquals(
      WearRealtimeTalkProgress().outputQueued(),
      WearRealtimeTalkProgress().outputQueued().userTranscriptFinalized("turn-b"),
    )
    val newer = playing.userTranscriptFinalized("turn-b")
    assertEquals(ActiveTalkState.Speaking, deriveWatchStatus(newer))
    assertEquals(newer, newer.outputQueued("turn-a"))
    assertEquals(ActiveTalkState.Thinking, deriveWatchStatus(newer.outputDrained()))
    assertEquals(ActiveTalkState.Listening, deriveWatchStatus(newer.outputQueued("turn-b").outputDrained()))
  }

  @Test
  fun `the end of a reply turn ends only the wait for that reply`() {
    val consult = consult("call-1")
    val waiting = WearRealtimeTalkProgress(pendingReply = WearRealtimeReply.Admitted(null)).consultOpened(consult)

    assertEquals(waiting.copy(pendingReply = null), waiting.replyEnded())
    assertEquals(ActiveTalkState.Listening, deriveWatchStatus(WearRealtimeTalkProgress(pendingReply = WearRealtimeReply.Admitted(null)).replyEnded()))
  }

  @Test
  fun `only a consult that announced an answer starts the wait for a reply`() {
    val consult = consult("call-1")
    val open = WearRealtimeTalkProgress().consultOpened(consult)
    val answering = open.consultAnswerSubmitting(consult)

    assertEquals(open, open.consultResultDelivered("call-1"))
    assertEquals(answering, answering.consultResultDelivered("call-2"))
    assertEquals(
      WearRealtimeTalkProgress(pendingReply = WearRealtimeReply.Admitted(null)),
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
  fun `a barge-in ends the wait for a reply but not the running consults`() {
    val consult = consult("call-1")
    val waiting = WearRealtimeTalkProgress(pendingReply = WearRealtimeReply.Admitted(null))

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
