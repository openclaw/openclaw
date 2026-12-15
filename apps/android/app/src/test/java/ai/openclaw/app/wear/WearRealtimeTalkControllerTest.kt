package ai.openclaw.app.wear

import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayRequestRejected
import ai.openclaw.wear.shared.WearDecodeResult
import ai.openclaw.wear.shared.WearEventType
import ai.openclaw.wear.shared.WearMessage
import ai.openclaw.wear.shared.WearProtocol
import ai.openclaw.wear.shared.WearProtocolCodec
import ai.openclaw.wear.shared.WearRealtimeAudioFrameType
import ai.openclaw.wear.shared.WearRealtimeTalkCodec
import ai.openclaw.wear.shared.WearRealtimeTalkSnapshot
import ai.openclaw.wear.shared.WearRealtimeTalkStatus
import android.util.Base64
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.shadows.ShadowSystemClock
import java.time.Duration
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
class WearRealtimeTalkControllerTest {
  @Test
  fun microphoneAcknowledgmentsPreserveProgressWithoutSendingTalkEvents() =
    runTest {
      val (controller, sent) = backgroundScope.recordingTalkController()
      assertTrue(controller.start("watch-a", "session-a", "attempt-a", null))
      try {
        controller.handleGatewayEvent(
          "talk.event",
          """{"relaySessionId":"relay-1","type":"transcript","role":"user","text":"Check the repository","final":true}""",
        )
        runCurrent()
        for (status in listOf(WearRealtimeTalkStatus.THINKING, WearRealtimeTalkStatus.SPEAKING)) {
          if (status == WearRealtimeTalkStatus.SPEAKING) {
            controller.handleGatewayEvent(
              "talk.event",
              """{"relaySessionId":"relay-1","type":"audio","audioBase64":"${Base64.encodeToString(ByteArray(32_000), Base64.NO_WRAP)}"}""",
            )
            runCurrent()
          }
          assertEquals(status, sent.last().status)
          val before = sent.size
          repeat(50) {
            controller.handleGatewayEvent("talk.event", """{"relaySessionId":"relay-1","type":"inputAudio"}""")
            runCurrent()
          }
          controller.handleGatewayEvent("talk.event", """{"relaySessionId":"retired-relay","type":"inputAudio"}""")
          runCurrent()
          assertEquals(status to before, controller.snapshot.value.status to sent.size)
        }
      } finally {
        controller.stop("watch-a", "attempt-a")
      }
    }

  @Test
  fun equalSnapshotsAreQuietButChangedTextAndNewAttemptsAreDelivered() =
    runTest {
      val (controller, sent) = backgroundScope.recordingTalkController()
      assertTrue(controller.start("watch-a", "session-a", "attempt-a", null))
      try {
        runCurrent()
        val listeningCount = sent.size
        repeat(3) {
          controller.handleGatewayEvent("talk.event", """{"relaySessionId":"relay-1","type":"ready"}""")
        }
        runCurrent()
        assertEquals(listeningCount, sent.size)

        val audio = Base64.encodeToString(ByteArray(32_000), Base64.NO_WRAP)
        controller.handleGatewayEvent("talk.event", """{"relaySessionId":"relay-1","type":"audio","audioBase64":"$audio"}""")
        runCurrent()
        assertEquals(WearRealtimeTalkStatus.SPEAKING, sent.last().status)
        val speakingCount = sent.size
        repeat(3) {
          controller.handleGatewayEvent("talk.event", """{"relaySessionId":"relay-1","type":"audio","audioBase64":"$audio"}""")
        }
        runCurrent()
        assertEquals(speakingCount, sent.size)

        controller.handleGatewayEvent(
          "talk.event",
          """{"relaySessionId":"relay-1","type":"transcript","role":"assistant","text":"Repository checked","final":true}""",
        )
        runCurrent()
        assertEquals(speakingCount + 1, sent.size)
        assertEquals(WearRealtimeTalkStatus.SPEAKING, sent.last().status)
        assertEquals(
          "Repository checked",
          sent
            .last()
            .conversation
            .single()
            .text,
        )

        controller.stop("watch-a", "attempt-a")
        assertTrue(controller.start("watch-a", "session-a", "attempt-b", null))
        runCurrent()
        assertEquals("attempt-b", sent.last().attemptId)
        assertEquals(controller.snapshot.value, sent.last())
      } finally {
        controller.stop("watch-a")
      }
    }

  @Test
  fun fullReplySurvivesBeyondTheWirePreview() =
    runTest {
      val controller = testTalkController()
      assertTrue(controller.start("watch-a", "session-a", "attempt-a", "de"))
      val text = "Grüße 👩🏽‍🚀".repeat(400) + "TRAILING SENTINEL"
      controller.handleGatewayEvent(
        "talk.event",
        buildJsonObject {
          put("relaySessionId", JsonPrimitive("relay-1"))
          put("type", JsonPrimitive("transcript"))
          put("role", JsonPrimitive("assistant"))
          put("text", JsonPrimitive(text))
          put("final", JsonPrimitive(true))
        }.toString(),
      )
      try {
        val entry =
          controller.snapshot.value.conversation
            .single()
        assertTrue(entry.textTruncated)
        assertTrue(entry.fullTextAvailable)
        val first = controller.readReply("watch-a", "session-a", "attempt-a", entry.id, 0, null)
        val second = controller.readReply("watch-a", "session-a", "attempt-a", entry.id, first.nextOffset!!, first.revision)
        assertEquals(text, first.text + second.text)
        assertEquals(
          ai.openclaw.wear.shared.WearReplyTextStatus.Unavailable,
          controller.readReply("watch-b", "session-a", "attempt-a", entry.id, 0, null).status,
        )
      } finally {
        controller.stop("watch-a", "attempt-a")
      }
    }

  @Test
  fun replyPagesRejectRevisionsFromGrowthAndOwnersFromReplacedTalk() =
    runTest {
      val controller = testTalkController()
      assertTrue(controller.start("watch-a", "session-a", "attempt-a", "de"))

      fun emit(
        text: String,
        final: Boolean,
      ) {
        controller.handleGatewayEvent(
          "talk.event",
          buildJsonObject {
            put("relaySessionId", JsonPrimitive("relay-1"))
            put("type", JsonPrimitive("transcript"))
            put("role", JsonPrimitive("assistant"))
            put("text", JsonPrimitive(text))
            put("final", JsonPrimitive(final))
          }.toString(),
        )
      }
      val text = "first ".repeat(1000)
      emit(text, false)
      val id =
        controller.snapshot.value.conversation
          .single()
          .id
      val first = controller.readReply("watch-a", "session-a", "attempt-a", id, 0, null)
      val previewBefore =
        controller.snapshot.value.conversation
          .single()
      emit(text + "TRAILING SENTINEL", true)
      val previewAfter =
        controller.snapshot.value.conversation
          .single()
      assertEquals(previewBefore.text, previewAfter.text)
      assertTrue(previewAfter.textRevision > previewBefore.textRevision)
      assertEquals(
        id,
        controller.snapshot.value.conversation
          .single()
          .id,
      )
      assertEquals(
        ai.openclaw.wear.shared.WearReplyTextStatus.Changed,
        controller.readReply("watch-a", "session-a", "attempt-a", id, first.nextOffset!!, first.revision).status,
      )
      val fresh = controller.readReply("watch-a", "session-a", "attempt-a", id, 0, null)
      val tail = controller.readReply("watch-a", "session-a", "attempt-a", id, fresh.nextOffset!!, fresh.revision)
      assertEquals(text + "TRAILING SENTINEL", fresh.text + tail.text)
      controller.stop("watch-a", "attempt-a")
      assertTrue(controller.start("watch-b", "session-b", "attempt-b", "de"))
      assertEquals(
        ai.openclaw.wear.shared.WearReplyTextStatus.Unavailable,
        controller.readReply("watch-a", "session-a", "attempt-a", id, 0, null).status,
      )
      controller.stop("watch-b", "attempt-b")
    }

  @Test
  fun oversizedTalkTextIsExplicitlyUnavailableRatherThanACompletePreview() =
    runTest {
      val controller = testTalkController()
      assertTrue(controller.start("watch-a", "session-a", "attempt-a", "de"))
      controller.handleGatewayEvent(
        "talk.event",
        buildJsonObject {
          put("relaySessionId", JsonPrimitive("relay-1"))
          put("type", JsonPrimitive("transcript"))
          put("role", JsonPrimitive("assistant"))
          put("text", JsonPrimitive("x".repeat(1_000_001)))
          put("final", JsonPrimitive(true))
        }.toString(),
      )
      val entry =
        controller.snapshot.value.conversation
          .single()
      assertTrue(entry.textTruncated)
      assertFalse(entry.fullTextAvailable)
      assertEquals(
        ai.openclaw.wear.shared.WearReplyTextStatus.TooLarge,
        controller.readReply("watch-a", "session-a", "attempt-a", entry.id, 0, null).status,
      )
      controller.stop("watch-a", "attempt-a")
    }

  @Test
  fun `playback deadline counts only audio remaining after slow chunk delivery`() {
    val chunkBytes = WearProtocol.REALTIME_AUDIO_SAMPLE_RATE_HZ / 10 * 2

    val first = advanceWearRealtimePlaybackDeadline(0L, 0L, chunkBytes)
    val second = advanceWearRealtimePlaybackDeadline(first, 100L, chunkBytes)
    val third = advanceWearRealtimePlaybackDeadline(second, 200L, chunkBytes)

    assertEquals(300L, third)
  }

  @Test
  fun `stop before a delayed start prevents relay resurrection`() =
    runTest {
      var gatewayCalls = 0
      val controller =
        testTalkController(
          requestGateway = { _, _, _ ->
            gatewayCalls += 1
            """{"relaySessionId":"relay-late"}"""
          },
        )

      assertTrue(controller.stop("watch-a", "attempt-a"))
      assertFalse(
        controller.start("watch-a", "session-a", "attempt-a", "de"),
      )
      assertEquals(0, gatewayCalls)
    }

  @Test
  fun `partial scoped stop rejects when no active owner can match`() =
    runTest {
      val controller =
        testTalkController(
          requestGateway = { _, _, _ -> """{"relaySessionId":"relay-late"}""" },
        )

      assertFalse(controller.stop(nodeId = "watch-a"))
      assertFalse(controller.stop(attemptId = "attempt-a"))
      assertTrue(controller.start("watch-b", "session-b", "attempt-b", "de"))
      assertTrue(controller.stop("watch-b", "attempt-b"))
    }

  @Test
  fun `abort during connecting keeps a missing late session off`() =
    runTest {
      val forcedChannelCloses = mutableListOf<String>()
      lateinit var controller: WearRealtimeTalkController
      controller =
        testTalkController(
          requestGateway = { _, _, _ -> """{"ok":true}""" },
          onSnapshot = { snapshot ->
            if (snapshot.status == WearRealtimeTalkStatus.CONNECTING) controller.abort()
          },
          onForceCloseWatchChannel = { owner -> forcedChannelCloses += owner.nodeId },
        )

      assertFalse(
        controller.start("watch-a", "session-a", "attempt-a", "de"),
      )
      assertEquals(listOf("watch-a"), forcedChannelCloses)
      assertEquals(WearRealtimeTalkStatus.OFF, controller.snapshot.value.status)
      assertEquals("attempt-a", controller.snapshot.value.attemptId)
    }

  @Test
  fun `disconnect during session creation closes a late relay`() =
    runTest {
      var connected = true
      val createStarted = CompletableDeferred<Unit>()
      val createResult = CompletableDeferred<String>()
      val gatewayMethods = mutableListOf<String>()
      val forcedChannelCloses = mutableListOf<String>()
      val controller =
        testTalkController(
          isConnected = { connected },
          requestGateway = { method, _, _ ->
            gatewayMethods += method
            if (method == "talk.session.create") {
              createStarted.complete(Unit)
              createResult.await()
            } else {
              """{"ok":true}"""
            }
          },
          onForceCloseWatchChannel = { owner -> forcedChannelCloses += owner.nodeId },
        )

      val startResult =
        async {
          controller.start("watch-a", "session-a", "attempt-a", "de")
        }
      createStarted.await()
      connected = false
      controller.abort()
      createResult.complete("""{"relaySessionId":"relay-late"}""")

      assertFalse(startResult.await())
      assertEquals(listOf("talk.session.create", "talk.session.close"), gatewayMethods)
      assertEquals(listOf("watch-a"), forcedChannelCloses)
      assertEquals(WearRealtimeTalkStatus.OFF, controller.snapshot.value.status)
      assertEquals("attempt-a", controller.snapshot.value.attemptId)
    }

  @Test
  fun `active session remains owned by the node that started it`() =
    runTest {
      val forcedChannelCloses = mutableListOf<String>()
      val controller =
        testTalkController(
          onForceCloseWatchChannel = { owner -> forcedChannelCloses += owner.nodeId },
        )

      assertTrue(
        controller.start("watch-a", "session-a", "attempt-a", "de"),
      )
      assertFalse(
        controller.start("watch-b", "session-a", "attempt-b", "de"),
      )
      assertFalse(
        controller.start("watch-a", "session-b", "attempt-b", "de"),
      )

      assertFalse(controller.stop("watch-b"))
      assertFalse(controller.stop("watch-a", "attempt-b"))
      assertTrue(controller.stop("watch-a", "attempt-a"))
      assertTrue(forcedChannelCloses.isEmpty())
    }

  @Test
  fun `late append error from a stopped session does not fail its replacement`() =
    runTest {
      var staleAppendError: ((String) -> Unit)? = null
      var createCount = 0
      val controller =
        testTalkController(
          requestGateway = { method, _, _ ->
            if (method == "talk.session.create") {
              createCount += 1
              """{"relaySessionId":"relay-$createCount"}"""
            } else {
              """{"ok":true}"""
            }
          },
          sendGatewayFrame = { _, _, _, onError ->
            if (staleAppendError == null) staleAppendError = onError
          },
        )

      assertTrue(controller.start("watch-a", "session-a", "attempt-a", "de"))
      controller.appendAudio("watch-a", ByteArray(2))
      runCurrent()
      assertTrue(staleAppendError != null)

      assertTrue(controller.stop("watch-a", "attempt-a"))
      assertTrue(controller.start("watch-a", "session-b", "attempt-b", "de"))
      staleAppendError?.invoke("request timeout")

      assertEquals(WearRealtimeTalkStatus.LISTENING, controller.snapshot.value.status)
      assertEquals("attempt-b", controller.snapshot.value.attemptId)
      assertTrue(controller.stop("watch-a", "attempt-b"))
    }

  @Test
  fun `late Watch output error from a stopped session does not fail its replacement`() =
    runTest {
      val outputStarted = CompletableDeferred<Unit>()
      val releaseOutput = CompletableDeferred<Unit>()
      var createCount = 0
      val controller =
        testTalkController(
          requestGateway = { method, _, _ ->
            if (method == "talk.session.create") {
              createCount += 1
              """{"relaySessionId":"relay-$createCount"}"""
            } else {
              """{"ok":true}"""
            }
          },
          sendWatchFrame = { _, _, _ ->
            outputStarted.complete(Unit)
            withContext(NonCancellable) {
              releaseOutput.await()
              error("wear link down")
            }
          },
        )

      assertTrue(controller.start("watch-a", "session-a", "attempt-a", "de"))
      controller.handleGatewayEvent(
        "talk.event",
        """
        {
          "relaySessionId":"relay-1",
          "type":"audio",
          "audioBase64":"${Base64.encodeToString(ByteArray(16), Base64.NO_WRAP)}"
        }
        """.trimIndent(),
      )
      outputStarted.await()

      assertTrue(controller.stop("watch-a", "attempt-a"))
      assertTrue(controller.start("watch-a", "session-b", "attempt-b", "de"))
      releaseOutput.complete(Unit)
      runCurrent()

      assertEquals(WearRealtimeTalkStatus.LISTENING, controller.snapshot.value.status)
      assertEquals("attempt-b", controller.snapshot.value.attemptId)
      assertTrue(controller.stop("watch-a", "attempt-b"))
    }

  @Test
  fun `stale close callback cannot abort replacement`() =
    runTest {
      var createCount = 0
      val controller =
        testTalkController(
          requestGateway = { method, _, _ ->
            if (method == "talk.session.create") {
              createCount += 1
              """{"relaySessionId":"relay-$createCount"}"""
            } else {
              """{"ok":true}"""
            }
          },
        )
      val staleOwner = WearRealtimeAttemptOwner("watch-a", "attempt-a", 1L)
      val replacementOwner = WearRealtimeAttemptOwner("watch-a", "attempt-b", 2L)

      assertTrue(controller.start(staleOwner, "session-a", "de"))
      controller.abort()
      assertTrue(controller.start(replacementOwner, "session-b", "de"))

      WearRealtimeTalkController::class.java
        .getDeclaredMethod(
          "abort",
          WearRealtimeAttemptOwner::class.java,
          String::class.java,
        ).apply { isAccessible = true }
        .invoke(controller, staleOwner, "relay-1")

      assertEquals(WearRealtimeTalkStatus.LISTENING, controller.snapshot.value.status)
      assertEquals("attempt-b", controller.snapshot.value.attemptId)
      assertTrue(controller.stop(replacementOwner))
    }

  @Test
  fun `stale relay events cannot mutate or dispatch into replacement`() =
    runTest {
      val gatewayMethods = mutableListOf<String>()
      var createCount = 0
      val controller =
        testTalkController(
          requestGateway = { method, _, _ ->
            gatewayMethods += method
            if (method == "talk.session.create") {
              createCount += 1
              """{"relaySessionId":"relay-$createCount"}"""
            } else {
              """{"ok":true}"""
            }
          },
        )
      val staleOwner = WearRealtimeAttemptOwner("watch-a", "attempt-a", 1L)
      val replacementOwner = WearRealtimeAttemptOwner("watch-a", "attempt-b", 2L)

      assertTrue(controller.start(staleOwner, "session-a", "de"))
      controller.handleGatewayEvent(
        "talk.event",
        """{"relaySessionId":"relay-1","type":"mark","markName":"stale-mark"}""",
      )
      controller.abort()
      assertTrue(controller.start(replacementOwner, "session-b", "de"))

      controller.invokePrivate(
        "handleTranscriptEvent",
        staleOwner,
        "relay-1",
        buildJsonObject {
          put("role", JsonPrimitive("user"))
          put("text", JsonPrimitive("stale transcript"))
          put("final", JsonPrimitive(true))
        },
      )
      controller.invokePrivate(
        "handleToolCallEvent",
        staleOwner,
        "relay-1",
        buildJsonObject {
          put("callId", JsonPrimitive("stale-call"))
          put("name", JsonPrimitive("stale-tool"))
        },
      )
      runCurrent()

      val snapshot = controller.snapshot.value
      assertTrue(snapshot.conversation.isEmpty())
      assertEquals(WearRealtimeTalkStatus.LISTENING, snapshot.status)
      assertEquals("attempt-b", snapshot.attemptId)
      assertFalse("talk.session.acknowledgeMark" in gatewayMethods)
      assertFalse("talk.client.toolCall" in gatewayMethods)
      assertTrue(controller.stop(replacementOwner))
    }

  @Test
  fun `replacement cancels delayed tool correlation when the session key is reused`() =
    runTest {
      val gatewayMethods = mutableListOf<String>()
      val oldToolStarted = CompletableDeferred<Unit>()
      val oldToolResponse = CompletableDeferred<String>()
      var createCount = 0
      val controller =
        testTalkController(
          requestGateway = { method, _, _ ->
            gatewayMethods += method
            when (method) {
              "talk.session.create" -> {
                createCount += 1
                """{"relaySessionId":"relay-$createCount"}"""
              }

              "talk.client.toolCall" -> {
                oldToolStarted.complete(Unit)
                oldToolResponse.await()
              }

              else -> {
                """{"ok":true}"""
              }
            }
          },
        )
      val staleOwner = WearRealtimeAttemptOwner("watch-a", "attempt-a", 1L)
      val replacementOwner = WearRealtimeAttemptOwner("watch-a", "attempt-b", 2L)

      assertTrue(controller.start(staleOwner, "session-main", "de"))
      controller.handleGatewayEvent(
        "talk.event",
        """
        {
          "relaySessionId":"relay-1",
          "type":"toolCall",
          "callId":"old-call",
          "name":"openclaw_agent_consult"
        }
        """.trimIndent(),
      )
      runCurrent()
      oldToolStarted.await()

      assertTrue(controller.stop(staleOwner))
      assertTrue(controller.start(replacementOwner, "session-main", "de"))
      oldToolResponse.complete("""{"runId":"old-run"}""")
      runCurrent()
      controller.handleGatewayEvent(
        "chat",
        """
        {
          "sessionKey":"session-main",
          "runId":"old-run",
          "state":"final",
          "message":{"role":"assistant","content":"stale"}
        }
        """.trimIndent(),
      )
      runCurrent()

      assertEquals(0, gatewayMethods.count { it == "talk.session.submitToolResult" })
      assertEquals(WearRealtimeTalkStatus.LISTENING, controller.snapshot.value.status)
      assertEquals("attempt-b", controller.snapshot.value.attemptId)
      assertTrue(controller.stop(replacementOwner))
    }

  @Test
  fun `retries without language when an older gateway rejects only that field`() =
    runTest {
      val createParams = mutableListOf<String?>()
      val controller =
        testTalkController(
          requestGateway = { method, params, _ ->
            if (method != "talk.session.create") {
              """{"ok":true}"""
            } else {
              createParams += params
              if (createParams.size == 1) {
                throw GatewayRequestRejected(
                  ErrorShape(
                    code = "INVALID_REQUEST",
                    message =
                      "invalid talk.session.create params: at root: unexpected property 'language'",
                  ),
                )
              }
              """{"relaySessionId":"relay-legacy"}"""
            }
          },
        )

      assertTrue(
        controller.start("watch-a", "session-a", "attempt-a", "de"),
      )

      assertEquals(2, createParams.size)
      assertTrue(createParams.first().orEmpty().contains("\"sessionKey\":\"session-a\""))
      assertTrue(createParams.first().orEmpty().contains(""""language":"de""""))
      assertFalse(createParams.last().orEmpty().contains(""""language""""))
      assertEquals(WearRealtimeTalkStatus.LISTENING, controller.snapshot.value.status)
      controller.stop("watch-a")
    }

  @Test
  fun `does not retry unrelated invalid requests`() =
    runTest {
      var createAttempts = 0
      val controller =
        testTalkController(
          requestGateway = { method, _, _ ->
            if (method == "talk.session.create") {
              createAttempts += 1
              throw GatewayRequestRejected(
                ErrorShape(
                  code = "INVALID_REQUEST",
                  message = "invalid talk.session.appendAudio params",
                ),
              )
            }
            """{"ok":true}"""
          },
        )

      assertFalse(
        controller.start("watch-a", "session-a", "attempt-a", "de"),
      )
      assertEquals(1, createAttempts)
    }

  @Test
  fun `does not force final transcripts and relays a provider-selected tool call`() =
    runTest {
      val gatewayCalls = mutableListOf<Pair<String, String?>>()
      val controller =
        testTalkController(
          requestGateway = { method, params, _ ->
            gatewayCalls += method to params
            when (method) {
              "talk.session.create" -> """{"relaySessionId":"relay-1"}"""
              "talk.client.toolCall" -> """{"runId":"run-1"}"""
              else -> """{"ok":true}"""
            }
          },
        )
      assertTrue(
        controller.start("watch-a", "session-a", "attempt-a", "de"),
      )

      controller.handleGatewayEvent(
        "talk.event",
        """{"relaySessionId":"relay-1","type":"transcript","role":"user","text":"Hello","final":true}""",
      )
      runCurrent()
      assertTrue(gatewayCalls.none { it.first == "talk.client.toolCall" })

      controller.handleGatewayEvent(
        "talk.event",
        """
        {
          "relaySessionId":"relay-1",
          "type":"toolCall",
          "callId":"call-1",
          "name":"openclaw_agent_consult",
          "args":{"question":"Check the repository"}
        }
        """.trimIndent(),
      )
      runCurrent()

      val toolCall = gatewayCalls.single { it.first == "talk.client.toolCall" }.second.orEmpty()
      assertTrue(toolCall.contains("\"sessionKey\":\"session-a\""))
      assertTrue(toolCall.contains("\"relaySessionId\":\"relay-1\""))
      assertTrue(toolCall.contains("\"callId\":\"call-1\""))
      assertEquals(WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)

      controller.handleGatewayEvent(
        "chat",
        """
        {
          "sessionKey":"other-session",
          "runId":"run-1",
          "state":"final",
          "message":{"role":"assistant","content":[{"type":"text","text":"Wrong session"}]}
        }
        """.trimIndent(),
      )
      runCurrent()
      assertTrue(gatewayCalls.none { it.first == "talk.session.submitToolResult" })

      controller.handleGatewayEvent(
        "chat",
        """
        {
          "sessionKey":"session-a",
          "runId":"run-1",
          "state":"final",
          "message":{"role":"assistant","content":[{"type":"text","text":"Repository checked"}]}
        }
        """.trimIndent(),
      )
      runCurrent()

      val result = gatewayCalls.single { it.first == "talk.session.submitToolResult" }.second.orEmpty()
      assertTrue(result.contains("\"sessionId\":\"relay-1\""))
      assertTrue(result.contains("\"callId\":\"call-1\""))
      assertTrue(result.contains("\"text\":\"Repository checked\""))
      assertTrue(controller.stop("watch-a"))
    }

  @Test
  fun `keeps agent working after the interim reply ends while a consult is pending`() =
    runTest {
      var submits = 0
      val controller =
        consultTalkController(
          submit = { controller, callId ->
            submits += 1
            controller.handleGatewayEvent("talk.event", consultResult(callId))
            """{"ok":true}"""
          },
        )
      assertTrue(controller.start("watch-a", "session-a", "attempt-a", "de"))

      controller.handleGatewayEvent(
        "talk.event",
        """{"relaySessionId":"relay-1","type":"toolCall","callId":"call-1","name":"openclaw_agent_consult","args":{"question":"Wait"}}""",
      )
      runCurrent()
      assertEquals(WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)

      controller.handleGatewayEvent("talk.event", relayAudio())
      runCurrent()
      assertEquals(WearRealtimeTalkStatus.SPEAKING, controller.snapshot.value.status)
      finishWatchPlayback()
      assertEquals(WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)
      assertFalse(controller.snapshot.value.listening)

      controller.handleGatewayEvent("talk.event", relayAudio())
      controller.handleGatewayEvent("talk.event", """{"relaySessionId":"relay-1","type":"clear","reason":"barge-in"}""")
      runCurrent()
      assertEquals(WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)
      controller.handleGatewayEvent("talk.event", """{"relaySessionId":"relay-1","type":"audioDone"}""")
      runCurrent()
      assertEquals(WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)

      controller.handleGatewayEvent(
        "chat",
        """{"sessionKey":"session-a","runId":"run-1","state":"final","message":{"role":"assistant","content":[{"type":"text","text":"Done"}]}}""",
      )
      runCurrent()
      assertEquals(1, submits)
      assertEquals(WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)
      assertFalse(controller.snapshot.value.listening)

      controller.handleGatewayEvent("talk.event", relayAudio())
      runCurrent()
      assertEquals(WearRealtimeTalkStatus.SPEAKING, controller.snapshot.value.status)
      finishWatchPlayback()
      assertEquals(WearRealtimeTalkStatus.LISTENING, controller.snapshot.value.status)
      assertTrue(controller.stop("watch-a"))
    }

  @Test
  fun `keeps agent working while the consult result submit is in flight`() =
    runTest {
      val submitResponses = mutableListOf<CompletableDeferred<String>>()
      val earlyToolCallResponse = CompletableDeferred<String>()
      val controller =
        consultTalkController(
          toolCall = { index -> if (index == 1) """{"runId":"run-1"}""" else earlyToolCallResponse.await() },
          submit = { _, _ -> CompletableDeferred<String>().also(submitResponses::add).await() },
        )
      assertTrue(controller.start("watch-a", "session-a", "attempt-a", "de"))

      controller.handleGatewayEvent("talk.event", consultToolCall("call-1"))
      runCurrent()
      controller.handleGatewayEvent("chat", consultCompletion("run-1", "final", "Done"))
      runCurrent()
      assertEquals(1, submitResponses.size)
      assertEquals(WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)
      controller.handleGatewayEvent("talk.event", relayAudio())
      runCurrent()
      finishWatchPlayback()
      assertEquals(WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)
      controller.handleGatewayEvent("talk.event", relayAudio())
      controller.handleGatewayEvent("talk.event", """{"relaySessionId":"relay-1","type":"clear","reason":"barge-in"}""")
      runCurrent()
      assertEquals(WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)

      controller.handleGatewayEvent("talk.event", consultResult("call-1", final = false))
      controller.handleGatewayEvent("talk.event", """{"relaySessionId":"relay-1","type":"audioDone"}""")
      runCurrent()
      assertEquals("A working result is not the delivered reply", WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)

      controller.handleGatewayEvent("talk.event", consultResult("call-1"))
      submitResponses[0].complete("""{"ok":true}""")
      runCurrent()
      assertEquals(WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)
      controller.handleGatewayEvent("talk.event", """{"relaySessionId":"relay-1","type":"audioDone"}""")
      runCurrent()
      assertEquals(WearRealtimeTalkStatus.LISTENING, controller.snapshot.value.status)

      controller.handleGatewayEvent("talk.event", consultToolCall("call-2"))
      runCurrent()
      controller.handleGatewayEvent("chat", consultCompletion("run-early", "final", "Early"))
      earlyToolCallResponse.complete("""{"runId":"run-early"}""")
      runCurrent()
      assertEquals(2, submitResponses.size)
      assertEquals(WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)
      controller.handleGatewayEvent("talk.event", relayAudio())
      runCurrent()
      finishWatchPlayback()
      assertEquals(WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)

      controller.handleGatewayEvent("talk.event", consultResult("call-2"))
      submitResponses[1].complete("""{"ok":true}""")
      runCurrent()
      assertEquals(WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)
      controller.handleGatewayEvent("talk.event", relayAudio())
      runCurrent()
      assertEquals(WearRealtimeTalkStatus.SPEAKING, controller.snapshot.value.status)
      finishWatchPlayback()
      assertEquals(WearRealtimeTalkStatus.LISTENING, controller.snapshot.value.status)
      assertTrue(controller.stop("watch-a"))
    }

  @Test
  fun `keeps agent working after a delivered consult result until the reply audio starts`() =
    runTest {
      val controller = consultTalkController()
      assertTrue(controller.start("watch-a", "session-a", "attempt-a", "de"))

      controller.handleGatewayEvent("talk.event", consultToolCall("call-1"))
      runCurrent()
      controller.handleGatewayEvent("talk.event", relayAudio())
      runCurrent()
      assertEquals(WearRealtimeTalkStatus.SPEAKING, controller.snapshot.value.status)

      controller.handleGatewayEvent("chat", consultCompletion("run-1", "final", "Done"))
      runCurrent()
      assertEquals(WearRealtimeTalkStatus.SPEAKING, controller.snapshot.value.status)
      finishWatchPlayback()
      assertEquals(WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)
      assertFalse(controller.snapshot.value.listening)

      controller.handleGatewayEvent("talk.event", """{"relaySessionId":"relay-1","type":"responseStarted","turnId":"turn-2"}""")
      runCurrent()
      assertEquals(WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)

      controller.handleGatewayEvent("talk.event", relayAudio())
      runCurrent()
      assertEquals(WearRealtimeTalkStatus.SPEAKING, controller.snapshot.value.status)
      controller.handleGatewayEvent("talk.event", """{"relaySessionId":"relay-1","type":"audioDone"}""")
      runCurrent()
      assertEquals(WearRealtimeTalkStatus.SPEAKING, controller.snapshot.value.status)
      finishWatchPlayback()
      assertEquals(WearRealtimeTalkStatus.LISTENING, controller.snapshot.value.status)
      assertTrue(controller.snapshot.value.listening)
      assertTrue(controller.stop("watch-a"))
    }

  @Test
  fun `returns to Listening when the awaited reply ends silently or is interrupted`() =
    runTest {
      val controller = consultTalkController()
      assertTrue(controller.start("watch-a", "session-a", "attempt-a", "de"))

      listOf(
        """{"relaySessionId":"relay-1","type":"audioDone"}""",
        """{"relaySessionId":"relay-1","type":"clear","reason":"barge-in"}""",
        TURN_CANCELLED_CLEAR,
      ).forEachIndexed { index, turnEnd ->
        controller.handleGatewayEvent("talk.event", consultToolCall("call-${index + 1}"))
        runCurrent()
        controller.handleGatewayEvent("chat", consultCompletion("run-${index + 1}", "final", "Done"))
        runCurrent()
        assertEquals(turnEnd, WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)

        controller.handleGatewayEvent("talk.event", turnEnd)
        runCurrent()
        assertEquals(turnEnd, WearRealtimeTalkStatus.LISTENING, controller.snapshot.value.status)

        controller.handleGatewayEvent("talk.event", relayAudio())
        runCurrent()
        finishWatchPlayback()
        assertEquals(turnEnd, WearRealtimeTalkStatus.LISTENING, controller.snapshot.value.status)
      }
      assertTrue(controller.stop("watch-a"))
    }

  @Test
  fun `does not restore agent working when the reply ends before the consult result submit returns`() =
    runTest {
      val submitResponses = mutableListOf<CompletableDeferred<String>>()
      val controller = consultTalkController(submit = { _, _ -> CompletableDeferred<String>().also(submitResponses::add).await() })
      assertTrue(controller.start("watch-a", "session-a", "attempt-a", "de"))

      listOf(
        """{"relaySessionId":"relay-1","type":"audioDone"}""",
        """{"relaySessionId":"relay-1","type":"clear","reason":"barge-in"}""",
        TURN_CANCELLED_CLEAR,
        relayAudio(),
      ).forEachIndexed { index, replyEnd ->
        val label = replyEnd.take(96)
        controller.handleGatewayEvent("talk.event", consultToolCall("call-${index + 1}"))
        runCurrent()
        controller.handleGatewayEvent("chat", consultCompletion("run-${index + 1}", "final", "Done"))
        runCurrent()
        assertEquals(label, index + 1, submitResponses.size)
        controller.handleGatewayEvent("talk.event", consultResult("call-${index + 1}"))
        runCurrent()
        assertEquals(label, WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)

        controller.handleGatewayEvent("talk.event", replyEnd)
        runCurrent()
        finishWatchPlayback()
        assertEquals(label, WearRealtimeTalkStatus.LISTENING, controller.snapshot.value.status)

        submitResponses[index].complete("""{"ok":true}""")
        runCurrent()
        finishWatchPlayback()
        assertEquals(label, WearRealtimeTalkStatus.LISTENING, controller.snapshot.value.status)
        assertTrue(label, controller.snapshot.value.listening)
      }
      assertTrue(controller.stop("watch-a"))
    }

  @Test
  fun `returns to Listening when the consult result submit ends without a delivered reply`() =
    runTest {
      val submitResponses = mutableListOf<CompletableDeferred<String>>()
      val controller = consultTalkController(submit = { _, _ -> CompletableDeferred<String>().also(submitResponses::add).await() })
      assertTrue(controller.start("watch-a", "session-a", "attempt-a", "de"))

      listOf("accepted without delivery", "cleared while submitting", "failed").forEachIndexed { index, case ->
        controller.handleGatewayEvent("talk.event", consultToolCall("call-${index + 1}"))
        runCurrent()
        controller.handleGatewayEvent("chat", consultCompletion("run-${index + 1}", "final", "Done"))
        runCurrent()
        assertEquals(case, index + 1, submitResponses.size)
        assertEquals(case, WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)

        if (case == "cleared while submitting") {
          controller.handleGatewayEvent("talk.event", """{"relaySessionId":"relay-1","type":"clear"}""")
          runCurrent()
          assertEquals("The result is still on its way", WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)
        }
        if (case == "failed") {
          submitResponses[index].completeExceptionally(IllegalStateException("gateway offline"))
        } else {
          submitResponses[index].complete("""{"ok":true}""")
        }
        runCurrent()
        assertEquals(case, WearRealtimeTalkStatus.LISTENING, controller.snapshot.value.status)
        finishWatchPlayback()
        assertEquals(case, WearRealtimeTalkStatus.LISTENING, controller.snapshot.value.status)
      }
      assertTrue(controller.stop("watch-a"))
    }

  @Test
  fun `an old consult settling keeps agent working for a newer question`() =
    runTest {
      val submitResponses = mutableMapOf<String, CompletableDeferred<String>>()
      val controller =
        consultTalkController(
          submit = { _, callId -> CompletableDeferred<String>().also { submitResponses[callId] = it }.await() },
        )
      assertTrue(controller.start("watch-a", "session-a", "attempt-a", "de"))
      var consults = 0

      fun submittingConsult(label: String): String {
        val callId = "call-${++consults}"
        controller.handleGatewayEvent("talk.event", USER_TURN)
        controller.handleGatewayEvent("talk.event", consultToolCall(callId))
        runCurrent()
        controller.handleGatewayEvent("talk.event", relayAudio())
        runCurrent()
        finishWatchPlayback()
        controller.handleGatewayEvent("chat", consultCompletion("run-$consults", "final", "Done"))
        runCurrent()
        assertTrue(label, callId in submitResponses)
        assertEquals(label, WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)
        return callId
      }

      fun replyStartsAndEnds(label: String) {
        controller.handleGatewayEvent("talk.event", relayAudio())
        runCurrent()
        assertEquals(label, WearRealtimeTalkStatus.SPEAKING, controller.snapshot.value.status)
        finishWatchPlayback()
        assertEquals(label, WearRealtimeTalkStatus.LISTENING, controller.snapshot.value.status)
      }

      submittingConsult("submit failed").let { old ->
        controller.handleGatewayEvent("talk.event", USER_TURN)
        submitResponses.getValue(old).completeExceptionally(IllegalStateException("gateway offline"))
        runCurrent()
        assertEquals("submit failed", WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)
        replyStartsAndEnds("submit failed")
      }

      submittingConsult("accepted without delivery").let { old ->
        controller.handleGatewayEvent("talk.event", USER_TURN)
        submitResponses.getValue(old).complete("""{"ok":true}""")
        runCurrent()
        assertEquals("accepted without delivery", WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)
        controller.handleGatewayEvent("talk.event", """{"relaySessionId":"relay-1","type":"clear","reason":"barge-in"}""")
        runCurrent()
        assertEquals("accepted without delivery", WearRealtimeTalkStatus.LISTENING, controller.snapshot.value.status)
      }

      submittingConsult("newer question steers the agent").let { old ->
        controller.handleGatewayEvent("talk.event", USER_TURN)
        controller.handleGatewayEvent(
          "talk.event",
          """{"relaySessionId":"relay-1","type":"toolCall","callId":"control-1","name":"openclaw_agent_control","args":{"text":"stop","mode":"cancel"}}""",
        )
        runCurrent()
        submitResponses.getValue(old).complete("""{"ok":true}""")
        runCurrent()
        assertEquals("newer question steers the agent", WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)
        replyStartsAndEnds("newer question steers the agent")
      }

      submittingConsult("newer question starts its own consult").let { old ->
        controller.handleGatewayEvent("talk.event", USER_TURN)
        val newer = "call-${++consults}"
        controller.handleGatewayEvent("talk.event", consultToolCall(newer))
        runCurrent()
        submitResponses.getValue(old).complete("""{"ok":true}""")
        runCurrent()
        assertEquals("newer question starts its own consult", WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)
        controller.handleGatewayEvent("chat", consultCompletion("run-$consults", "final", "Done"))
        runCurrent()
        submitResponses.getValue(newer).completeExceptionally(IllegalStateException("gateway offline"))
        runCurrent()
        assertEquals("newer question starts its own consult", WearRealtimeTalkStatus.LISTENING, controller.snapshot.value.status)
      }
      assertTrue(controller.stop("watch-a"))
    }

  @Test
  fun `the silent end of an old consult reply keeps agent working for a newer question`() =
    runTest {
      val controller = consultTalkController()
      assertTrue(controller.start("watch-a", "session-a", "attempt-a", "de"))

      controller.handleGatewayEvent("talk.event", consultToolCall("call-1"))
      runCurrent()
      controller.handleGatewayEvent("chat", consultCompletion("run-1", "final", "Done"))
      runCurrent()
      assertEquals(WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)

      controller.handleGatewayEvent("talk.event", USER_TURN)
      controller.handleGatewayEvent("talk.event", """{"relaySessionId":"relay-1","type":"audioDone"}""")
      runCurrent()
      assertEquals(WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)

      controller.handleGatewayEvent("talk.event", relayAudio())
      runCurrent()
      assertEquals(WearRealtimeTalkStatus.SPEAKING, controller.snapshot.value.status)
      finishWatchPlayback()
      assertEquals(WearRealtimeTalkStatus.LISTENING, controller.snapshot.value.status)
      assertTrue(controller.stop("watch-a"))
    }

  @Test
  fun `a consult takes over the wait from the question it answers`() =
    runTest {
      val controller = consultTalkController(toolCall = { "{}" }, submit = { _, _ -> """{"ok":true}""" })
      assertTrue(controller.start("watch-a", "session-a", "attempt-a", "de"))

      controller.handleGatewayEvent("talk.event", USER_TURN)
      runCurrent()
      assertEquals(WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)
      controller.handleGatewayEvent("talk.event", consultToolCall("call-1"))
      runCurrent()
      assertEquals(WearRealtimeTalkStatus.LISTENING, controller.snapshot.value.status)
      assertTrue(controller.stop("watch-a"))
    }

  @Test
  fun `a cancelled turn ends its consults before their requests settle`() =
    runTest {
      val toolCallResponses = mutableListOf<CompletableDeferred<String>>()
      val submitResponses = mutableListOf<CompletableDeferred<String>>()
      val controller =
        consultTalkController(
          toolCall = { CompletableDeferred<String>().also(toolCallResponses::add).await() },
          submit = { _, _ -> CompletableDeferred<String>().also(submitResponses::add).await() },
        )
      assertTrue(controller.start("watch-a", "session-a", "attempt-a", "de"))
      val cancelledResult = consultResult("call-1", result = """{"status":"cancelled","message":"OpenClaw cancelled this consult before completion. Do not restart it."}""")

      controller.handleGatewayEvent("talk.event", USER_TURN)
      controller.handleGatewayEvent("talk.event", consultToolCall("call-1"))
      runCurrent()
      assertEquals(WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)
      controller.handleGatewayEvent("talk.event", TURN_CANCELLED_CLEAR)
      runCurrent()
      assertEquals(WearRealtimeTalkStatus.LISTENING, controller.snapshot.value.status)

      toolCallResponses[0].complete("""{"runId":"run-1"}""")
      runCurrent()
      assertEquals("A late tool call acknowledgement is not new work", WearRealtimeTalkStatus.LISTENING, controller.snapshot.value.status)
      controller.handleGatewayEvent("chat", consultCompletion("run-1", "final", "Late"))
      runCurrent()
      assertEquals(1, submitResponses.size)
      controller.handleGatewayEvent("talk.event", cancelledResult)
      submitResponses[0].complete("""{"ok":true}""")
      runCurrent()
      finishWatchPlayback()
      assertEquals(WearRealtimeTalkStatus.LISTENING, controller.snapshot.value.status)

      controller.handleGatewayEvent("talk.event", consultToolCall("call-2"))
      runCurrent()
      toolCallResponses[1].complete("""{"runId":"run-2"}""")
      runCurrent()
      assertEquals(WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)
      controller.handleGatewayEvent("chat", consultCompletion("run-2", "final", "Done"))
      runCurrent()
      controller.handleGatewayEvent("talk.event", TURN_CANCELLED_CLEAR)
      runCurrent()
      assertEquals("The Gateway cancelled the turn while the result was submitting", WearRealtimeTalkStatus.LISTENING, controller.snapshot.value.status)
      controller.handleGatewayEvent("talk.event", consultResult("call-2", result = """{"status":"cancelled"}"""))
      submitResponses[1].complete("""{"ok":true}""")
      runCurrent()
      finishWatchPlayback()
      assertEquals(WearRealtimeTalkStatus.LISTENING, controller.snapshot.value.status)
      assertTrue(controller.stop("watch-a"))
    }

  @Test
  fun `silent turn end keeps agent working while another consult is pending`() =
    runTest {
      val controller = consultTalkController()
      assertTrue(controller.start("watch-a", "session-a", "attempt-a", "de"))

      controller.handleGatewayEvent("talk.event", consultToolCall("call-1"))
      controller.handleGatewayEvent("talk.event", consultToolCall("call-2"))
      runCurrent()
      controller.handleGatewayEvent("chat", consultCompletion("run-1", "final", "First"))
      runCurrent()
      controller.handleGatewayEvent("talk.event", """{"relaySessionId":"relay-1","type":"audioDone"}""")
      runCurrent()
      assertEquals(WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)

      controller.handleGatewayEvent("chat", consultCompletion("run-2", "error", null))
      runCurrent()
      assertEquals(WearRealtimeTalkStatus.LISTENING, controller.snapshot.value.status)
      assertTrue(controller.stop("watch-a"))
    }

  @Test
  fun `does not wait for a reply after a failed empty or cancelled consult result`() =
    runTest {
      var failSubmit = false
      val controller =
        consultTalkController(
          submit = { controller, callId ->
            if (failSubmit) error("gateway offline")
            controller.handleGatewayEvent("talk.event", consultResult(callId))
            """{"ok":true}"""
          },
        )
      assertTrue(controller.start("watch-a", "session-a", "attempt-a", "de"))
      var consults = 0

      fun consult(
        label: String,
        state: String,
        text: String?,
        beforeCompletion: (String) -> Unit = {},
      ) {
        val index = ++consults
        controller.handleGatewayEvent("talk.event", consultToolCall("call-$index"))
        runCurrent()
        assertEquals(label, WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)
        beforeCompletion("call-$index")
        controller.handleGatewayEvent("chat", consultCompletion("run-$index", state, text))
        runCurrent()
        assertEquals(label, WearRealtimeTalkStatus.LISTENING, controller.snapshot.value.status)
        controller.handleGatewayEvent("talk.event", relayAudio())
        runCurrent()
        finishWatchPlayback()
        assertEquals(label, WearRealtimeTalkStatus.LISTENING, controller.snapshot.value.status)
      }

      consult("error", "error", null)
      consult("aborted", "aborted", null)
      consult("empty", "final", " ")
      consult("cancelled", "final", "Late") { callId ->
        controller.handleGatewayEvent("talk.event", """{"relaySessionId":"relay-1","type":"toolCallCancelled","callId":"$callId"}""")
      }
      failSubmit = true
      consult("submit failed", "final", "Lost")
      assertTrue(controller.stop("watch-a"))
    }

  @Test
  fun `an awaited reply does not carry into the next session`() =
    runTest {
      var sessions = 0
      val controller =
        consultTalkController(
          relaySessionId = { "relay-${++sessions}" },
          submit = { controller, callId ->
            controller.handleGatewayEvent("talk.event", consultResult(callId, relaySessionId = "relay-$sessions"))
            """{"ok":true}"""
          },
        )

      listOf("stop", "close", "error").forEachIndexed { index, end ->
        val relay = "relay-${index + 1}"
        assertTrue(end, controller.start("watch-a", "session-a", "attempt-$index", "de"))
        controller.handleGatewayEvent("talk.event", consultToolCall("call-1", relay))
        runCurrent()
        controller.handleGatewayEvent("chat", consultCompletion("run-${index + 1}", "final", "Done"))
        runCurrent()
        assertEquals(end, WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)
        when (end) {
          "stop" -> assertTrue(controller.stop("watch-a"))
          "close" -> controller.handleGatewayEvent("talk.event", """{"relaySessionId":"$relay","type":"close","reason":"completed"}""")
          "error" -> controller.handleGatewayEvent("talk.event", """{"relaySessionId":"$relay","type":"error","message":"Provider failed"}""")
        }
        runCurrent()
        assertFalse(end, controller.snapshot.value.status == WearRealtimeTalkStatus.THINKING)
      }

      assertTrue(controller.start("watch-a", "session-a", "attempt-last", "de"))
      controller.handleGatewayEvent("talk.event", relayAudio("relay-4"))
      runCurrent()
      assertEquals(WearRealtimeTalkStatus.SPEAKING, controller.snapshot.value.status)
      finishWatchPlayback()
      assertEquals(WearRealtimeTalkStatus.LISTENING, controller.snapshot.value.status)
      assertTrue(controller.stop("watch-a"))
    }

  @Test
  fun `a final transcript that follows its consult tool call is not a new question`() =
    runTest {
      var failToolCall = false
      var failSubmit = false
      val controller =
        consultTalkController(
          toolCall = { index -> if (failToolCall) error("gateway offline") else """{"runId":"run-$index"}""" },
          submit = { controller, callId ->
            if (failSubmit) error("gateway offline")
            controller.handleGatewayEvent("talk.event", consultResult(callId))
            """{"ok":true}"""
          },
        )
      assertTrue(controller.start("watch-a", "session-a", "attempt-a", "de"))
      var consults = 0

      fun status() = controller.snapshot.value.status

      fun consultCalled(): Int {
        val index = ++consults
        controller.handleGatewayEvent("talk.event", consultToolCall("call-$index"))
        runCurrent()
        return index
      }

      consultCalled().let { index ->
        val label = "transcript during the filler, consult fails"
        assertEquals(label, WearRealtimeTalkStatus.THINKING, status())
        controller.handleGatewayEvent("talk.event", relayAudio())
        runCurrent()
        controller.handleGatewayEvent("talk.event", USER_TURN)
        assertEquals(label, WearRealtimeTalkStatus.SPEAKING, status())
        finishWatchPlayback()
        assertEquals(label, WearRealtimeTalkStatus.THINKING, status())
        controller.handleGatewayEvent("chat", consultCompletion("run-$index", "error", null))
        runCurrent()
        assertEquals(label, WearRealtimeTalkStatus.LISTENING, status())
      }

      consultCalled().let { index ->
        val label = "transcript after the filler, consult ends without text"
        controller.handleGatewayEvent("talk.event", relayAudio())
        runCurrent()
        finishWatchPlayback()
        controller.handleGatewayEvent("talk.event", USER_TURN)
        assertEquals(label, WearRealtimeTalkStatus.THINKING, status())
        controller.handleGatewayEvent("chat", consultCompletion("run-$index", "final", " "))
        runCurrent()
        assertEquals(label, WearRealtimeTalkStatus.LISTENING, status())
      }

      consultCalled().let { index ->
        val label = "transcript without a filler, result submit fails"
        controller.handleGatewayEvent("talk.event", USER_TURN)
        assertEquals(label, WearRealtimeTalkStatus.THINKING, status())
        failSubmit = true
        controller.handleGatewayEvent("chat", consultCompletion("run-$index", "final", "Lost"))
        runCurrent()
        failSubmit = false
        assertEquals(label, WearRealtimeTalkStatus.LISTENING, status())
      }

      failToolCall = true
      consultCalled()
      assertEquals("consult request failed before its transcript", WearRealtimeTalkStatus.LISTENING, status())
      controller.handleGatewayEvent("talk.event", USER_TURN)
      assertEquals("transcript of a consult that already failed", WearRealtimeTalkStatus.LISTENING, status())
      assertTrue(controller.stop("watch-a"))
    }

  @Test
  fun `a second final transcript after a consult tool call is a newer question`() =
    runTest {
      val controller = consultTalkController()
      assertTrue(controller.start("watch-a", "session-a", "attempt-a", "de"))

      fun status() = controller.snapshot.value.status

      controller.handleGatewayEvent("talk.event", consultToolCall("call-1"))
      runCurrent()
      controller.handleGatewayEvent("talk.event", USER_TURN)
      controller.handleGatewayEvent("talk.event", USER_TURN)
      controller.handleGatewayEvent("chat", consultCompletion("run-1", "error", null))
      runCurrent()
      assertEquals("tool call first", WearRealtimeTalkStatus.THINKING, status())
      controller.handleGatewayEvent("talk.event", relayAudio())
      runCurrent()
      assertEquals("tool call first", WearRealtimeTalkStatus.SPEAKING, status())
      finishWatchPlayback()
      assertEquals("tool call first", WearRealtimeTalkStatus.LISTENING, status())

      controller.handleGatewayEvent("talk.event", USER_TURN)
      controller.handleGatewayEvent("talk.event", consultToolCall("call-2"))
      runCurrent()
      controller.handleGatewayEvent("talk.event", USER_TURN)
      controller.handleGatewayEvent("chat", consultCompletion("run-2", "error", null))
      runCurrent()
      assertEquals("transcript first", WearRealtimeTalkStatus.THINKING, status())
      controller.handleGatewayEvent("talk.event", """{"relaySessionId":"relay-1","type":"clear","reason":"barge-in"}""")
      runCurrent()
      assertEquals("transcript first", WearRealtimeTalkStatus.LISTENING, status())
      assertTrue(controller.stop("watch-a"))
    }

  @Test
  fun `the late close of an old consult cannot hide a consult that opened in between`() =
    runTest {
      val oldSubmit = CompletableDeferred<String>()
      val testThread = Thread.currentThread()
      val holdStatusLock = AtomicBoolean(false)
      val statusLockHeld = CountDownLatch(1)
      val newerConsultOpen = AtomicBoolean(false)
      val statusesWithNewerConsult = CopyOnWriteArrayList<WearRealtimeTalkStatus>()
      val relayFailure = AtomicReference<Throwable?>()
      lateinit var controller: WearRealtimeTalkController
      controller =
        consultTalkController(
          submit = { _, callId -> if (callId == "call-1") oldSubmit.await() else CompletableDeferred<String>().await() },
          onSnapshot = { snapshot ->
            if (newerConsultOpen.get()) statusesWithNewerConsult += snapshot.status
            if (holdStatusLock.compareAndSet(true, false)) {
              statusLockHeld.countDown()
              val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
              while (testThread.state != Thread.State.BLOCKED && System.nanoTime() < deadline) Thread.sleep(1)
              check(testThread.state == Thread.State.BLOCKED) { "The close of the old consult never waited for the status lock" }
              controller.handleGatewayEvent("talk.event", consultToolCall("call-2"))
              newerConsultOpen.set(true)
            }
          },
        )
      assertTrue(controller.start("watch-a", "session-a", "attempt-a", "de"))
      controller.handleGatewayEvent("talk.event", consultToolCall("call-1"))
      runCurrent()
      controller.handleGatewayEvent("chat", consultCompletion("run-1", "final", "Done"))
      runCurrent()
      assertEquals(WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)

      holdStatusLock.set(true)
      val relayThread =
        thread {
          runCatching {
            controller.handleGatewayEvent(
              "talk.event",
              """{"relaySessionId":"relay-1","type":"transcript","role":"assistant","text":"Moment","final":true}""",
            )
          }.onFailure(relayFailure::set)
        }
      assertTrue(statusLockHeld.await(10, TimeUnit.SECONDS))
      oldSubmit.complete("""{"ok":true}""")
      runCurrent()
      relayThread.join(TimeUnit.SECONDS.toMillis(20))
      assertFalse(relayThread.isAlive)
      runCurrent()

      assertNull(relayFailure.get())
      assertTrue(newerConsultOpen.get())
      assertEquals(emptyList<WearRealtimeTalkStatus>(), statusesWithNewerConsult.filter { it == WearRealtimeTalkStatus.LISTENING })
      assertEquals(WearRealtimeTalkStatus.THINKING, controller.snapshot.value.status)
      assertTrue(controller.stop("watch-a"))
    }

  @Test
  fun `a consult the provider cancelled no longer shows agent working`() =
    runTest {
      val heldSubmits = mutableMapOf<String, CompletableDeferred<String>>()
      var holdSubmit = false
      var submits = 0
      val controller =
        consultTalkController(
          submit = { controller, callId ->
            submits += 1
            if (holdSubmit) {
              CompletableDeferred<String>().also { heldSubmits[callId] = it }.await()
            } else {
              controller.handleGatewayEvent("talk.event", consultResult(callId))
              """{"ok":true}"""
            }
          },
        )
      assertTrue(controller.start("watch-a", "session-a", "attempt-a", "de"))

      fun status() = controller.snapshot.value.status

      fun relay(event: String) {
        controller.handleGatewayEvent("talk.event", event)
        runCurrent()
      }

      fun cancelled(callId: String) = """{"relaySessionId":"relay-1","type":"toolCallCancelled","callId":"$callId"}"""

      relay(consultToolCall("call-1"))
      assertEquals("running consult", WearRealtimeTalkStatus.THINKING, status())
      relay(cancelled("call-1"))
      assertEquals("running consult", WearRealtimeTalkStatus.LISTENING, status())
      controller.handleGatewayEvent("chat", consultCompletion("run-1", "final", "Late"))
      runCurrent()
      assertEquals("The cancelled consult still hands its result back", 1, submits)
      assertEquals("running consult", WearRealtimeTalkStatus.LISTENING, status())

      relay(consultToolCall("call-2"))
      relay(relayAudio())
      relay("""{"relaySessionId":"relay-1","type":"clear","reason":"barge-in"}""")
      assertEquals("after a barge-in", WearRealtimeTalkStatus.THINKING, status())
      relay(cancelled("call-2"))
      assertEquals("after a barge-in", WearRealtimeTalkStatus.LISTENING, status())

      relay(consultToolCall("call-3"))
      relay(consultToolCall("call-4"))
      relay(cancelled("call-3"))
      assertEquals("another consult is open", WearRealtimeTalkStatus.THINKING, status())
      controller.handleGatewayEvent("chat", consultCompletion("run-4", "error", null))
      runCurrent()
      assertEquals("another consult is open", WearRealtimeTalkStatus.LISTENING, status())

      holdSubmit = true
      relay(consultToolCall("call-5"))
      controller.handleGatewayEvent("chat", consultCompletion("run-5", "final", "Done"))
      runCurrent()
      assertEquals("result submit in flight", WearRealtimeTalkStatus.THINKING, status())
      relay(cancelled("call-5"))
      assertEquals("result submit in flight", WearRealtimeTalkStatus.LISTENING, status())
      relay(consultResult("call-5"))
      heldSubmits.getValue("call-5").complete("""{"ok":true}""")
      runCurrent()
      assertEquals("result submit in flight", WearRealtimeTalkStatus.LISTENING, status())
      assertTrue(controller.stop("watch-a"))
    }

  @Test
  fun `each relay input changes the watch status as the transition table says`() =
    runTest {
      val thinking = WearRealtimeTalkStatus.THINKING
      val listening = WearRealtimeTalkStatus.LISTENING
      val speaking = WearRealtimeTalkStatus.SPEAKING
      val bargeIn = """{"relaySessionId":"relay-1","type":"clear","reason":"barge-in"}"""
      val turnEnded = """{"relaySessionId":"relay-1","type":"audioDone"}"""
      val control =
        """{"relaySessionId":"relay-1","type":"toolCall","callId":"control-1","name":"openclaw_agent_control","args":{"text":"stop","mode":"cancel"}}"""

      fun cancelled(callId: String) = """{"relaySessionId":"relay-1","type":"toolCallCancelled","callId":"$callId"}"""

      suspend fun row(
        name: String,
        steps: TransitionRow.() -> Unit,
      ) {
        val row = TransitionRow(this, name)
        assertTrue(name, row.controller.start("watch-a", "session-a", "attempt-a", "de"))
        row.expect(listening)
        row.steps()
        assertTrue(name, row.controller.stop("watch-a"))
        runCurrent()
      }

      row("ready") {
        relay(USER_TURN, thinking)
        relay("""{"relaySessionId":"relay-1","type":"ready"}""", listening)
      }
      row("final user transcript") {
        relay(USER_TURN, thinking)
        relay(relayAudio(), speaking)
        playbackEnds(listening)
      }
      row("final user transcript after its consult tool call") {
        relay(consultToolCall("call-1"), thinking)
        relay(USER_TURN, thinking)
        agentRunEnds("run-1", "error", null, thinking)
        submitReturns("call-1", listening)
      }
      row("final user transcript during playback") {
        relay(relayAudio(), speaking)
        relay(USER_TURN, speaking)
        playbackEnds(listening)
      }
      row("consult tool call") {
        relay(USER_TURN, thinking)
        relay(consultToolCall("call-1"), thinking)
        agentRunEnds("run-1", "error", null, thinking)
        submitReturns("call-1", listening)
      }
      row("consult tool call whose request fails") {
        toolCallFails = true
        relay(consultToolCall("call-1"), thinking)
        submitReturns("call-1", listening)
      }
      row("tool call that steers the running agent") {
        relay(control, listening)
        relay(consultToolCall("call-1"), thinking)
        relay(control, thinking)
      }
      row("filler audio and the end of its playback") {
        relay(consultToolCall("call-1"), thinking)
        relay(relayAudio(), speaking)
        playbackEnds(thinking)
      }
      row("end of a turn nobody waits for") {
        relay(turnEnded, listening)
        relay(consultToolCall("call-1"), thinking)
        relay(turnEnded, thinking)
      }
      row("agent run ends with text, result delivered, reply plays") {
        relay(consultToolCall("call-1"), thinking)
        agentRunEnds("run-1", "final", "Done", thinking)
        relay(consultResult("call-1"), thinking)
        submitReturns("call-1", thinking)
        relay(relayAudio(), speaking)
        playbackEnds(listening)
      }
      row("tool result that announces no reply") {
        relay(consultToolCall("call-1"), thinking)
        relay(consultResult("call-1", final = false), thinking)
        relay(consultResult("call-9"), thinking)
        relay(consultResult("call-1"), thinking)
        agentRunEnds("run-1", "error", null, thinking)
        submitReturns("call-1", listening)
      }
      row("awaited reply turn ends without audio") {
        relay(consultToolCall("call-1"), thinking)
        agentRunEnds("run-1", "final", "Done", thinking)
        relay(consultResult("call-1"), thinking)
        relay(turnEnded, listening)
        submitReturns("call-1", listening)
      }
      row("awaited reply turn ends without audio while another consult is open") {
        relay(consultToolCall("call-1"), thinking)
        relay(consultToolCall("call-2"), thinking)
        agentRunEnds("run-1", "final", "Done", thinking)
        relay(consultResult("call-1"), thinking)
        relay(turnEnded, thinking)
        relay(cancelled("call-2"), listening)
      }
      row("barge-in") {
        relay(consultToolCall("call-1"), thinking)
        agentRunEnds("run-1", "final", "Done", thinking)
        relay(consultResult("call-1"), thinking)
        relay(bargeIn, listening)
        relay(USER_TURN, thinking)
        relay(bargeIn, listening)
        relay(consultToolCall("call-2"), thinking)
        relay(relayAudio(), speaking)
        relay(bargeIn, thinking)
      }
      row("cancelled turn") {
        relay(consultToolCall("call-1"), thinking)
        relay(consultToolCall("call-2"), thinking)
        relay(TURN_CANCELLED_CLEAR, listening)
        agentRunEnds("run-1", "final", "Late", listening)
        relay(consultResult("call-1"), listening)
        submitReturns("call-1", listening)
      }
      row("provider cancels a consult") {
        relay(consultToolCall("call-1"), thinking)
        relay(consultToolCall("call-2"), thinking)
        relay(cancelled("call-1"), thinking)
        relay(cancelled("call-2"), listening)
      }
      row("result submit ends without a delivery") {
        relay(consultToolCall("call-1"), thinking)
        agentRunEnds("run-1", "final", "Done", thinking)
        submitReturns("call-1", listening)
        relay(consultToolCall("call-2"), thinking)
        agentRunEnds("run-2", "final", "Done", thinking)
        submitFails("call-2", listening)
      }
      row("result delivered while another consult waits for its transcript") {
        relay(USER_TURN, thinking)
        relay(consultToolCall("call-1"), thinking)
        relay(consultToolCall("call-2"), thinking)
        agentRunEnds("run-1", "final", "Done", thinking)
        relay(consultResult("call-1"), thinking)
        submitReturns("call-1", thinking)
        relay(relayAudio(), speaking)
        playbackEnds(thinking)
        relay(USER_TURN, thinking)
        agentRunEnds("run-2", "error", null, thinking)
        submitReturns("call-2", listening)
      }
      row("barge-in while a consult waits for its transcript") {
        relay(consultToolCall("call-1"), thinking)
        relay(relayAudio(), speaking)
        relay(bargeIn, thinking)
        relay(USER_TURN, thinking)
        agentRunEnds("run-1", "error", null, thinking)
        submitReturns("call-1", listening)
      }
      row("provider cancels a consult that waits for its transcript") {
        relay(consultToolCall("call-1"), thinking)
        relay(consultToolCall("call-2"), thinking)
        relay(cancelled("call-1"), thinking)
        relay(USER_TURN, thinking)
        relay(cancelled("call-2"), listening)
        relay(consultToolCall("call-3"), thinking)
        relay(cancelled("call-3"), listening)
        relay(USER_TURN, thinking)
      }
      row("consult the Gateway forced from a transcript heard during playback") {
        relay(relayAudio(), speaking)
        relay(USER_TURN, speaking)
        relay(consultToolCall("call-1", forced = true), speaking)
        submitReturns("call-1", speaking)
        playbackEnds(thinking)
        agentRunEnds("run-1", "error", null, thinking)
        submitReturns("call-1", listening)
        relay(USER_TURN, thinking)
      }
      row("failed consult that never got its transcript, then a new question") {
        relay(consultToolCall("call-1"), thinking)
        agentRunEnds("run-1", "error", null, thinking)
        relay(consultResult("call-1"), thinking)
        submitReturns("call-1", listening)
        relay(relayAudio(), speaking)
        relay(turnEnded, speaking)
        playbackEnds(listening)
        relay(USER_TURN, thinking)
      }
      row("barge-in on the reply to a failed consult that never got its transcript") {
        relay(consultToolCall("call-1"), thinking)
        agentRunEnds("run-1", "error", null, thinking)
        relay(consultResult("call-1"), thinking)
        submitReturns("call-1", listening)
        relay(relayAudio(), speaking)
        relay(bargeIn, listening)
        relay(USER_TURN, thinking)
      }
      row("reply to a failed consult ends while another consult waits for its transcript") {
        relay(consultToolCall("call-1"), thinking)
        relay(consultToolCall("call-2"), thinking)
        agentRunEnds("run-1", "error", null, thinking)
        relay(consultResult("call-1"), thinking)
        submitReturns("call-1", thinking)
        relay(turnEnded, thinking)
        relay(USER_TURN, thinking)
        agentRunEnds("run-2", "error", null, thinking)
        relay(consultResult("call-2"), thinking)
        submitReturns("call-2", listening)
        relay(USER_TURN, thinking)
      }
      row("late transcript of a failed consult before the reply to its result ends") {
        relay(consultToolCall("call-1"), thinking)
        agentRunEnds("run-1", "error", null, thinking)
        relay(consultResult("call-1"), thinking)
        submitReturns("call-1", listening)
        relay(USER_TURN, listening)
        relay(turnEnded, listening)
        relay(USER_TURN, thinking)
      }
      row("result submit ends while another consult or a question is waiting") {
        relay(USER_TURN, thinking)
        relay(consultToolCall("call-1"), thinking)
        relay(USER_TURN, thinking)
        relay(consultToolCall("call-2"), thinking)
        agentRunEnds("run-1", "final", "Done", thinking)
        submitReturns("call-1", thinking)
        relay(USER_TURN, thinking)
        agentRunEnds("run-2", "final", "Done", thinking)
        submitFails("call-2", thinking)
        relay(relayAudio(), speaking)
        playbackEnds(listening)
      }
    }

  @Test
  fun `keeps an early chat completion until the tool call run id arrives`() =
    runTest {
      val toolCallResponse = CompletableDeferred<String>()
      val submittedResults = mutableListOf<String>()
      val controller =
        testTalkController(
          requestGateway = { method, params, _ ->
            when (method) {
              "talk.session.create" -> {
                """{"relaySessionId":"relay-1"}"""
              }

              "talk.client.toolCall" -> {
                toolCallResponse.await()
              }

              "talk.session.submitToolResult" -> {
                submittedResults += params.orEmpty()
                """{"ok":true}"""
              }

              else -> {
                """{"ok":true}"""
              }
            }
          },
        )
      assertTrue(
        controller.start("watch-a", "session-a", "attempt-a", null),
      )

      controller.handleGatewayEvent(
        "talk.event",
        """{"relaySessionId":"relay-1","type":"toolCall","callId":"call-1","name":"openclaw_agent_consult"}""",
      )
      runCurrent()
      controller.handleGatewayEvent(
        "chat",
        """
        {
          "sessionKey":"session-a",
          "runId":"run-early",
          "state":"final",
          "message":{"role":"assistant","content":"Early result"}
        }
        """.trimIndent(),
      )
      toolCallResponse.complete("""{"runId":"run-early"}""")
      runCurrent()

      assertEquals(1, submittedResults.size)
      assertTrue(submittedResults.single().contains("\"text\":\"Early result\""))
      assertTrue(controller.stop("watch-a"))
    }

  @Test
  fun `relays realtime agent control without starting another consult`() =
    runTest {
      val gatewayCalls = mutableListOf<Pair<String, String?>>()
      val controller =
        testTalkController(
          requestGateway = { method, params, _ ->
            gatewayCalls += method to params
            when (method) {
              "talk.session.create" -> """{"relaySessionId":"relay-1"}"""
              "talk.session.steer" -> """{"status":"steered","message":"Stopping"}"""
              else -> """{"ok":true}"""
            }
          },
        )
      assertTrue(
        controller.start("watch-a", "session-a", "attempt-a", null),
      )

      controller.handleGatewayEvent(
        "talk.event",
        """
        {
          "relaySessionId":"relay-1",
          "type":"toolCall",
          "callId":"control-1",
          "name":"openclaw_agent_control",
          "args":{"text":"stop","mode":"cancel"}
        }
        """.trimIndent(),
      )
      runCurrent()

      assertTrue(gatewayCalls.none { it.first == "talk.client.toolCall" })
      val steer = gatewayCalls.single { it.first == "talk.session.steer" }.second.orEmpty()
      assertTrue(steer.contains("\"sessionId\":\"relay-1\""))
      assertTrue(steer.contains("\"sessionKey\":\"session-a\""))
      assertTrue(steer.contains("\"mode\":\"cancel\""))
      val result = gatewayCalls.single { it.first == "talk.session.submitToolResult" }.second.orEmpty()
      assertTrue(result.contains("\"callId\":\"control-1\""))
      assertTrue(result.contains("\"status\":\"steered\""))
      assertTrue(controller.stop("watch-a"))
    }

  @Test
  fun `chunks provider audio and sends clear in order`() =
    runTest {
      val output = mutableListOf<Pair<WearRealtimeAudioFrameType, ByteArray>>()
      val controller =
        testTalkController(
          sendWatchFrame = { _, type, payload -> output += type to payload },
        )
      assertTrue(
        controller.start("watch-a", "session-a", "attempt-a", "de"),
      )
      val audio =
        ByteArray(WearProtocol.MAX_REALTIME_AUDIO_FRAME_BYTES * 2 + 8) { index ->
          (index % 127).toByte()
        }

      controller.handleGatewayEvent(
        "talk.event",
        """
        {
          "relaySessionId":"relay-1",
          "type":"audio",
          "audioBase64":"${Base64.encodeToString(audio, Base64.NO_WRAP)}"
        }
        """.trimIndent(),
      )
      controller.handleGatewayEvent(
        "talk.event",
        """{"relaySessionId":"relay-1","type":"clear"}""",
      )
      runCurrent()

      assertEquals(
        listOf(
          WearProtocol.MAX_REALTIME_AUDIO_FRAME_BYTES,
          WearProtocol.MAX_REALTIME_AUDIO_FRAME_BYTES,
          8,
        ),
        output
          .filter { it.first == WearRealtimeAudioFrameType.OUTPUT_PCM }
          .map { it.second.size },
      )
      val deliveredAudio =
        output
          .filter { it.first == WearRealtimeAudioFrameType.OUTPUT_PCM }
          .flatMap { it.second.asIterable() }
          .toByteArray()
      assertArrayEquals(audio, deliveredAudio)
      assertEquals(WearRealtimeAudioFrameType.CLEAR_OUTPUT, output.last().first)
      assertTrue(controller.stop("watch-a"))
    }

  @Test
  fun `relays provider output larger than the frame queue capacity`() =
    runTest {
      val output = mutableListOf<ByteArray>()
      val controller =
        testTalkController(
          sendWatchFrame = { _, type, payload ->
            if (type == WearRealtimeAudioFrameType.OUTPUT_PCM) output += payload
          },
        )
      assertTrue(controller.start("watch-a", "session-a", "attempt-a", "de"))
      val audio =
        ByteArray(WearProtocol.MAX_REALTIME_AUDIO_FRAME_BYTES * 65 + 8) { index ->
          (index % 127).toByte()
        }

      controller.handleGatewayEvent(
        "talk.event",
        """
        {
          "relaySessionId":"relay-1",
          "type":"audio",
          "audioBase64":"${Base64.encodeToString(audio, Base64.NO_WRAP)}"
        }
        """.trimIndent(),
      )
      runCurrent()

      val deliveredAudio = output.flatMap { it.asIterable() }.toByteArray()
      assertArrayEquals(audio, deliveredAudio)
      assertEquals(WearRealtimeTalkStatus.SPEAKING, controller.snapshot.value.status)
      assertTrue(controller.stop("watch-a"))
    }

  @Test
  fun `stops chunking provider output when the session is aborted`() =
    runTest {
      val output = mutableListOf<ByteArray>()
      lateinit var controller: WearRealtimeTalkController
      controller =
        testTalkController(
          sendWatchFrame = { _, type, payload ->
            if (type == WearRealtimeAudioFrameType.OUTPUT_PCM) {
              output += payload
              if (output.size == 1) controller.abort()
            }
          },
        )
      assertTrue(controller.start("watch-a", "session-a", "attempt-a", "de"))
      val audio = ByteArray(WearProtocol.MAX_REALTIME_AUDIO_FRAME_BYTES * 3)

      controller.handleGatewayEvent(
        "talk.event",
        """
        {
          "relaySessionId":"relay-1",
          "type":"audio",
          "audioBase64":"${Base64.encodeToString(audio, Base64.NO_WRAP)}"
        }
        """.trimIndent(),
      )
      runCurrent()

      assertEquals(1, output.size)
      assertEquals(WearRealtimeTalkStatus.OFF, controller.snapshot.value.status)
    }

  @Test
  fun `fails when queued provider output exceeds the byte budget`() =
    runTest {
      val outputStarted = CompletableDeferred<Unit>()
      val releaseOutput = CompletableDeferred<Unit>()
      val forcedChannelCloses = mutableListOf<String>()
      val controller =
        testTalkController(
          sendWatchFrame = { _, type, _ ->
            if (type == WearRealtimeAudioFrameType.OUTPUT_PCM) {
              outputStarted.complete(Unit)
              releaseOutput.await()
            }
          },
          onForceCloseWatchChannel = { forcedChannelCloses += it.nodeId },
        )
      assertTrue(controller.start("watch-a", "session-a", "attempt-a", "de"))
      val audio = ByteArray(WearProtocol.MAX_REALTIME_AUDIO_FRAME_BYTES * 65)
      val event =
        """
        {
          "relaySessionId":"relay-1",
          "type":"audio",
          "audioBase64":"${Base64.encodeToString(audio, Base64.NO_WRAP)}"
        }
        """.trimIndent()

      controller.handleGatewayEvent("talk.event", event)
      outputStarted.await()
      controller.handleGatewayEvent("talk.event", event)

      assertEquals(WearRealtimeTalkStatus.ERROR, controller.snapshot.value.status)
      assertEquals(listOf("watch-a"), forcedChannelCloses)
      releaseOutput.complete(Unit)
      runCurrent()
    }

  @Test
  fun `fails instead of dropping Watch audio when the input queue is full`() =
    runTest {
      val forcedChannelCloses = mutableListOf<String>()
      val controller =
        testTalkController(
          onForceCloseWatchChannel = { forcedChannelCloses += it.nodeId },
        )
      assertTrue(controller.start("watch-a", "session-a", "attempt-a", "de"))

      repeat(65) { index ->
        controller.appendAudio("watch-a", byteArrayOf(index.toByte(), 0))
      }

      assertEquals(WearRealtimeTalkStatus.ERROR, controller.snapshot.value.status)
      assertEquals(listOf("watch-a"), forcedChannelCloses)
      runCurrent()
    }

  @Test
  fun `reports an error and closes the relay when watch audio delivery fails`() =
    runTest {
      val gatewayMethods = mutableListOf<String>()
      val forcedChannelCloses = mutableListOf<String>()
      val controller =
        testTalkController(
          requestGateway = { method, _, _ ->
            gatewayMethods += method
            if (method == "talk.session.create") {
              """{"relaySessionId":"relay-1"}"""
            } else {
              """{"ok":true}"""
            }
          },
          sendWatchFrame = { _, _, _ -> error("wear link down") },
          onForceCloseWatchChannel = { owner -> forcedChannelCloses += owner.nodeId },
        )
      assertTrue(
        controller.start("watch-a", "session-a", "attempt-a", "de"),
      )

      controller.handleGatewayEvent(
        "talk.event",
        """
        {
          "relaySessionId":"relay-1",
          "type":"audio",
          "audioBase64":"${Base64.encodeToString(ByteArray(16), Base64.NO_WRAP)}"
        }
        """.trimIndent(),
      )
      runCurrent()

      assertEquals(WearRealtimeTalkStatus.ERROR, controller.snapshot.value.status)
      assertEquals("Unable to send audio to Watch", controller.snapshot.value.statusText)
      assertTrue("talk.session.close" in gatewayMethods)
      assertEquals(listOf("watch-a"), forcedChannelCloses)
    }
}

private fun CoroutineScope.recordingTalkController(): Pair<WearRealtimeTalkController, List<WearRealtimeTalkSnapshot>> {
  val sent = mutableListOf<WearRealtimeTalkSnapshot>()
  val bridge =
    WearProxyBridge(
      scope = this,
      sender =
        WearMessageSender { _, path, data ->
          check(path == WearProtocol.EVENT_PATH)
          val event = (WearProtocolCodec.decode(data) as WearDecodeResult.Success).message as WearMessage.Event
          check(event.event == WearEventType.Talk)
          sent += WearRealtimeTalkCodec.decode(checkNotNull(event.payload))
        },
      peerResolver = WearPeerResolver { setOf("watch-a") },
      handleRequest = { _, _ -> error("No watch request expected") },
    )
  return testTalkController(onSnapshot = { bridge.publishTalk(WearRealtimeTalkCodec.encode(it)) }) to sent
}

private fun CoroutineScope.testTalkController(
  isConnected: () -> Boolean = { true },
  requestGateway: suspend (String, String?, Long) -> String = { method, _, _ ->
    if (method == "talk.session.create") """{"relaySessionId":"relay-1"}""" else """{"ok":true}"""
  },
  sendGatewayFrame: suspend (String, String?, Long, (String) -> Unit) -> Unit = { _, _, _, _ -> },
  sendWatchFrame: suspend (WearRealtimeAttemptOwner, WearRealtimeAudioFrameType, ByteArray) -> Unit = { _, _, _ -> },
  onSnapshot: (WearRealtimeTalkSnapshot) -> Unit = {},
  onForceCloseWatchChannel: (WearRealtimeAttemptOwner) -> Unit = {},
): WearRealtimeTalkController =
  WearRealtimeTalkController(
    scope = this,
    isConnected = isConnected,
    requestGateway = requestGateway,
    sendGatewayFrame = sendGatewayFrame,
    sendWatchFrame = sendWatchFrame,
    onSnapshot = onSnapshot,
    onForceCloseWatchChannel = onForceCloseWatchChannel,
  )

private suspend fun WearRealtimeTalkController.start(
  nodeId: String,
  sessionKey: String,
  attemptId: String,
  language: String?,
): Boolean =
  start(
    owner = testWearRealtimeOwner(nodeId, attemptId),
    sessionKey = sessionKey,
    language = language,
  )

private fun CoroutineScope.consultTalkController(
  relaySessionId: () -> String = { "relay-1" },
  toolCall: suspend (index: Int) -> String = { index -> """{"runId":"run-$index"}""" },
  submit: suspend (controller: WearRealtimeTalkController, callId: String) -> String = { controller, callId ->
    controller.handleGatewayEvent("talk.event", consultResult(callId))
    """{"ok":true}"""
  },
  onSnapshot: (WearRealtimeTalkSnapshot) -> Unit = {},
): WearRealtimeTalkController {
  lateinit var controller: WearRealtimeTalkController
  var toolCalls = 0
  controller =
    testTalkController(
      requestGateway = { method, paramsJson, _ ->
        when (method) {
          "talk.session.create" -> {
            """{"relaySessionId":"${relaySessionId()}"}"""
          }

          "talk.client.toolCall" -> {
            toolCall(++toolCalls)
          }

          "talk.session.submitToolResult" -> {
            submit(
              controller,
              Json
                .parseToJsonElement(checkNotNull(paramsJson))
                .jsonObject
                .getValue("callId")
                .jsonPrimitive.content,
            )
          }

          else -> {
            """{"ok":true}"""
          }
        }
      },
      onSnapshot = onSnapshot,
    )
  return controller
}

@OptIn(ExperimentalCoroutinesApi::class)
private class TransitionRow(
  private val scope: TestScope,
  private val name: String,
) {
  private val submits = mutableMapOf<String, CompletableDeferred<String>>()
  var toolCallFails = false
  val controller =
    scope.consultTalkController(
      toolCall = { index -> if (toolCallFails) error("gateway offline") else """{"runId":"run-$index"}""" },
      submit = { _, callId -> CompletableDeferred<String>().also { submits[callId] = it }.await() },
    )

  fun expect(status: WearRealtimeTalkStatus) = assertEquals(name, status, controller.snapshot.value.status)

  fun relay(
    event: String,
    status: WearRealtimeTalkStatus,
  ) {
    controller.handleGatewayEvent("talk.event", event)
    scope.runCurrent()
    expect(status)
  }

  fun agentRunEnds(
    runId: String,
    state: String,
    text: String?,
    status: WearRealtimeTalkStatus,
  ) {
    controller.handleGatewayEvent("chat", consultCompletion(runId, state, text))
    scope.runCurrent()
    expect(status)
  }

  fun playbackEnds(status: WearRealtimeTalkStatus) {
    scope.finishWatchPlayback()
    expect(status)
  }

  fun submitReturns(
    callId: String,
    status: WearRealtimeTalkStatus,
  ) {
    assertTrue("$name: no result submit for $callId", submits.getValue(callId).complete("""{"ok":true}"""))
    scope.runCurrent()
    expect(status)
  }

  fun submitFails(
    callId: String,
    status: WearRealtimeTalkStatus,
  ) {
    assertTrue("$name: no result submit for $callId", submits.getValue(callId).completeExceptionally(IllegalStateException("gateway offline")))
    scope.runCurrent()
    expect(status)
  }
}

private const val USER_TURN =
  """{"relaySessionId":"relay-1","type":"transcript","role":"user","text":"Question","final":true}"""

private const val TURN_CANCELLED_CLEAR =
  """{"relaySessionId":"relay-1","type":"clear","talkEvent":{"type":"turn.cancelled","turnId":"turn-1","payload":{"reason":"client-cancelled"},"final":true}}"""

private fun consultToolCall(
  callId: String,
  relaySessionId: String = "relay-1",
  forced: Boolean = false,
): String = """{"relaySessionId":"$relaySessionId","type":"toolCall","callId":"$callId","name":"openclaw_agent_consult","forced":$forced}"""

private fun consultResult(
  callId: String,
  final: Boolean = true,
  result: String = """{"text":"Done"}""",
  relaySessionId: String = "relay-1",
): String = """{"relaySessionId":"$relaySessionId","type":"toolResult","callId":"$callId","talkEvent":{"type":"tool.result","callId":"$callId","turnId":"turn-1","payload":{"result":$result},"final":$final}}"""

private fun consultCompletion(
  runId: String,
  state: String,
  text: String?,
): String {
  val message = text?.let { ""","message":{"role":"assistant","content":"$it"}""" }.orEmpty()
  return """{"sessionKey":"session-a","runId":"$runId","state":"$state"$message}"""
}

private fun relayAudio(relaySessionId: String = "relay-1"): String = """{"relaySessionId":"$relaySessionId","type":"audio","audioBase64":"${Base64.encodeToString(ByteArray(4_800), Base64.NO_WRAP)}"}"""

@OptIn(ExperimentalCoroutinesApi::class)
private fun TestScope.finishWatchPlayback() {
  ShadowSystemClock.advanceBy(Duration.ofSeconds(1))
  advanceTimeBy(40L)
  runCurrent()
}

private fun WearRealtimeTalkController.appendAudio(
  nodeId: String,
  payload: ByteArray,
) {
  val attemptId = snapshot.value.attemptId ?: return
  appendAudio(testWearRealtimeOwner(nodeId, attemptId), payload)
}

private fun testWearRealtimeOwner(
  nodeId: String,
  attemptId: String,
): WearRealtimeAttemptOwner =
  WearRealtimeAttemptOwner(
    nodeId = nodeId,
    attemptId = attemptId,
    channelGeneration = attemptId.hashCode().toLong(),
  )

private fun WearRealtimeTalkController.invokePrivate(
  name: String,
  vararg args: Any,
) {
  javaClass.declaredMethods
    .single { method ->
      method.name == name &&
        method.parameterTypes.size == args.size &&
        method.parameterTypes.zip(args).all { (type, arg) -> type.isAssignableFrom(arg.javaClass) }
    }.apply { isAccessible = true }
    .invoke(this, *args)
}
