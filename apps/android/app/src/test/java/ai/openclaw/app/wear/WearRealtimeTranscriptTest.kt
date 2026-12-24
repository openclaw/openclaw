package ai.openclaw.app.wear

import ai.openclaw.wear.shared.WearRealtimeTalkCodec
import ai.openclaw.wear.shared.WearRealtimeTalkRole
import ai.openclaw.wear.shared.WearRealtimeTalkSnapshot
import ai.openclaw.wear.shared.WearRealtimeTalkStatus
import ai.openclaw.wear.shared.WearReplyText
import ai.openclaw.wear.shared.WearReplyTextStatus
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class WearRealtimeTranscriptTest {
  @Test
  fun `blank replacements never erase words or manufacture a user question`() =
    withTranscript { controller, snapshot ->
      for (blank in listOf("", " \n")) {
        val before = snapshot()
        controller.transcript("user", blank)
        controller.transcript("user", blank, final = true)
        assertEquals(before, snapshot())

        controller.transcript("user", "Hello")
        val open = snapshot().conversation.last()
        controller.transcript("user", blank, snapshot = true)
        assertEquals(open, snapshot().conversation.last())
        controller.transcript("user", blank, final = true)
        val closed = snapshot().conversation.last()
        assertEquals(open.id, closed.id)
        assertEquals("Hello", closed.text)
        assertFalse(closed.streaming)
        assertEquals(before.status, snapshot().status)
        assertEquals(before.conversation.size + 1, snapshot().conversation.size)
      }
    }

  @Test
  fun `a cancelled reply stays separate while delayed events leave the next reply open`() =
    withTranscript { controller, snapshot ->
      controller.transcript("assistant", "Your appointment", turnId = "first")
      val first = snapshot().conversation.single()
      controller.turnEvent("clear", "turn.cancelled", "first")
      assertFalse(snapshot().conversation.single().streaming)

      controller.transcript("user", "Weather?", final = true, turnId = "second")
      assertEquals(WearRealtimeTalkStatus.THINKING, snapshot().status)
      controller.transcript("assistant", "Mostly", turnId = "second")
      val second = snapshot().conversation.last()
      controller.turnEvent("clear", "turn.cancelled", "first")
      controller.turnEvent("audioDone", "turn.ended", "first")
      controller.handleGatewayEvent("talk.event", """{"relaySessionId":"relay-1","type":"clear"}""")
      controller.transcript("assistant", " sunny", turnId = "second")
      val entries = snapshot().conversation
      assertEquals(listOf("Your appointment", "Weather?", "Mostly sunny"), entries.map { it.text })
      assertEquals(first.id, entries.first().id)
      assertNotEquals(first.id, second.id)
      assertEquals(second.id, entries.last().id)
      assertTrue(entries.last().streaming)
      controller.turnEvent("audioDone", "turn.ended", "second")
      assertFalse(snapshot().conversation.last().streaming)
      assertEquals(WearRealtimeTalkStatus.LISTENING, snapshot().status)
    }

  @Test
  fun `a new identified turn cannot reuse an unfinished reply even without a clear`() =
    withTranscript { controller, snapshot ->
      controller.transcript("assistant", "Old", turnId = "a")
      controller.transcript("assistant", "New", turnId = "b")
      controller.transcript("assistant", "", final = true, turnId = "a")
      controller.transcript("assistant", " reply", turnId = "b")
      assertEquals(listOf("Old", "New reply"), snapshot().conversation.map { it.text })
      assertFalse(snapshot().conversation.first().streaming)
      assertTrue(snapshot().conversation.last().streaming)
      controller.turnEvent("audioDone", "turn.cancelled", "b")
      assertFalse(snapshot().conversation.last().streaming)
    }

  @Test
  fun `an overlapping question follows its input final across a response switch but not a session reset`() =
    withTranscript { controller, snapshot ->
      controller.transcript("user", "New question", snapshot = true, turnId = "a")
      val question = snapshot().conversation.single()
      controller.turnEvent("audioDone", "turn.cancelled", "a")
      controller.handleGatewayEvent("talk.event", """{"relaySessionId":"relay-1","type":"responseStarted","turnId":"b"}""")
      controller.transcript("user", "New question?", final = true, snapshot = true, turnId = "b")
      val corrected = snapshot().conversation.single()
      assertEquals(question.id, corrected.id)
      assertEquals("New question?", corrected.text)
      assertFalse(corrected.streaming)

      controller.transcript("user", "Before", turnId = "b")
      controller.turnEvent("audioDone", "turn.ended", "b")
      controller.transcript("user", " after", turnId = "c")
      assertEquals("Before after", snapshot().conversation.last().text)
      controller.turnEvent("audioDone", "turn.ended", "c")
      controller.handleGatewayEvent(
        "talk.event",
        """{"relaySessionId":"relay-1","type":"inputAudio","talkEvent":{"type":"input.audio.delta","turnId":"next"}}""",
      )
      controller.handleGatewayEvent(
        "talk.event",
        """{"relaySessionId":"relay-1","type":"clear","talkEvent":{"type":"turn.cancelled","turnId":"next","payload":{"reason":"session.continuity.reset"}}}""",
      )
      controller.transcript("user", "Fresh", turnId = "d")
      assertEquals(listOf("New question?", "Before after", "Fresh"), snapshot().conversation.map { it.text })
      assertFalse(snapshot().conversation[1].streaming)
    }

  @Test
  fun `only explicit continuity loss closes pending input after the response has ended`() =
    withTranscript { controller, snapshot ->
      controller.transcript("user", "Before", turnId = "ended")
      val draft = snapshot().conversation.single()
      controller.turnEvent("audioDone", "turn.ended", "ended")
      controller.handleGatewayEvent("talk.event", """{"relaySessionId":"relay-1","type":"clear"}""")
      controller.handleGatewayEvent("talk.event", """{"relaySessionId":"relay-1","type":"ready"}""")
      assertEquals(draft, snapshot().conversation.single())

      controller.handleGatewayEvent("talk.event", """{"relaySessionId":"relay-1","type":"clear","reason":"session.continuity.reset"}""")
      controller.transcript("user", "Fresh", turnId = "next")
      val entries = snapshot().conversation
      assertEquals(listOf("Before", "Fresh"), entries.map { it.text })
      assertEquals(draft.copy(streaming = false), entries.first())
      assertNotEquals(draft.id, entries.last().id)
    }

  @Test
  fun `relay deltas retain whitespace and separate roles until authoritative final text`() =
    withTranscript { controller, snapshot ->
      controller.transcript("assistant", "Hello")
      controller.transcript("assistant", " ")
      val spaced = snapshot().conversation.single()
      assertEquals("Hello ", spaced.text)
      assertEquals(2L, spaced.textRevision)
      assertTrue(spaced.streaming)

      controller.transcript("user", "Turn")
      controller.transcript("assistant", "world")
      controller.transcript("assistant", " world")
      controller.transcript("user", " left")
      val assistant = snapshot().conversation.single { it.role == WearRealtimeTalkRole.ASSISTANT }
      val user = snapshot().conversation.single { it.role == WearRealtimeTalkRole.USER }
      assertEquals("Hello world world", assistant.text)
      assertEquals("Turn left", user.text)
      assertEquals(spaced.id, assistant.id)

      controller.transcript("assistant", "Hello, world!", final = true)
      val final = snapshot().conversation.single { it.role == WearRealtimeTalkRole.ASSISTANT }
      assertEquals("Hello, world!", final.text)
      assertEquals(assistant.id, final.id)
      assertFalse(final.streaming)
      assertEquals(5L, final.textRevision)

      controller.transcript("assistant", "Next")
      assertEquals(3, snapshot().conversation.size)
      val next = snapshot().conversation.last()
      assertEquals("Next", next.text)
      assertNotEquals(final.id, next.id)
    }

  @Test
  fun `snapshot corrections replace deltas and retention limits never advertise partial full text`() =
    withTranscript { controller, snapshot ->
      controller.transcript("user", "draft")
      controller.transcript("user", "correct", snapshot = true)
      controller.transcript("user", "ed")
      val corrected = snapshot().conversation.single()
      assertEquals("corrected", corrected.text)
      controller.transcript("user", "Corrected.", final = true, snapshot = true)
      val final = snapshot().conversation.single()
      assertEquals("Corrected.", final.text)
      assertFalse(final.streaming)

      val prefix = "x".repeat(1_600)
      controller.transcript("assistant", prefix)
      controller.transcript("assistant", " tail")
      val preview = snapshot().conversation.last()
      assertEquals(WearReplyText.preview(prefix + " tail"), preview.text)
      assertTrue(preview.textTruncated)
      assertTrue(preview.fullTextAvailable)
      val page = controller.readReply("watch-a", "session-a", "attempt-a", preview.id, 0, null)
      assertEquals(WearReplyTextStatus.Ready, page.status)
      assertEquals(prefix + " tail", page.text)

      controller.transcript("assistant", "y".repeat(WearReplyText.MAX_TEXT_LENGTH))
      controller.transcript("assistant", "z")
      val tooLarge = snapshot().conversation.last()
      assertFalse(tooLarge.fullTextAvailable)
      val unavailable = controller.readReply("watch-a", "session-a", "attempt-a", tooLarge.id, 0, null)
      assertEquals(WearReplyTextStatus.TooLarge, unavailable.status)

      controller.transcript("assistant", "Recovered", final = true)
      val recovered = snapshot().conversation.last()
      assertEquals("Recovered", recovered.text)
      assertTrue(recovered.fullTextAvailable)
      assertFalse(recovered.textTruncated)
    }
}

private fun withTranscript(block: (WearRealtimeTalkController, () -> WearRealtimeTalkSnapshot) -> Unit) =
  runTest {
    var wire = WearRealtimeTalkSnapshot()
    val controller = transcriptController { wire = it }
    val owner = WearRealtimeAttemptOwner("watch-a", "attempt-a", 1L)
    assertTrue(controller.start(owner, "session-a", "en"))
    try {
      block(controller) { wire }
    } finally {
      controller.stop(owner)
    }
  }

private fun WearRealtimeTalkController.turnEvent(
  type: String,
  outcome: String,
  turnId: String,
) {
  handleGatewayEvent(
    "talk.event",
    """{"relaySessionId":"relay-1","type":"$type","talkEvent":{"type":"$outcome","turnId":"$turnId","final":true}}""",
  )
}

private fun CoroutineScope.transcriptController(
  onSnapshot: (WearRealtimeTalkSnapshot) -> Unit,
): WearRealtimeTalkController =
  WearRealtimeTalkController(
    scope = this,
    isConnected = { true },
    requestGateway = { method, _, _ ->
      if (method == "talk.session.create") """{"relaySessionId":"relay-1"}""" else """{"ok":true}"""
    },
    sendGatewayFrame = { _, _, _, _ -> },
    sendWatchFrame = { _, _, _ -> },
    onSnapshot = { snapshot ->
      val payload = WearRealtimeTalkCodec.encode(snapshot)
      onSnapshot(WearRealtimeTalkCodec.decode(payload))
    },
  )

private fun WearRealtimeTalkController.transcript(
  role: String,
  text: String,
  final: Boolean = false,
  snapshot: Boolean = false,
  turnId: String? = null,
) {
  val payload =
    buildJsonObject {
      put("relaySessionId", "relay-1")
      put("type", "transcript")
      put("role", role)
      put("text", text)
      put("final", final)
      if (snapshot) put("textMode", "snapshot")
      if (turnId != null) put("talkEvent", buildJsonObject { put("turnId", turnId) })
    }
  handleGatewayEvent("talk.event", payload.toString())
}
