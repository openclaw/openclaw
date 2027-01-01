package ai.openclaw.app.chat

import ai.openclaw.app.NodeApp
import ai.openclaw.app.i18n.NativeStringResources
import ai.openclaw.app.ui.chat.ChatTimelineItem
import ai.openclaw.app.ui.chat.buildTimeline
import ai.openclaw.app.ui.chat.completedToolGroupSummary
import ai.openclaw.app.ui.chat.prepareChatHistory
import ai.openclaw.app.ui.chat.splitChatAttachmentMessage
import androidx.core.os.LocaleListCompat
import androidx.room3.Room
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import java.util.concurrent.Executor

@RunWith(RobolectricTestRunner::class)
@OptIn(ExperimentalCoroutinesApi::class)
class RoomChatTranscriptCacheTest {
  private var deferNextDatabaseOperation = false
  private var deferredDatabaseOperation: Runnable? = null
  private val database: GatewayCacheDatabase =
    Room
      .inMemoryDatabaseBuilder(RuntimeEnvironment.getApplication(), GatewayCacheDatabase::class.java)
      .allowMainThreadQueries()
      .setQueryCoroutineContext(
        Executor { operation ->
          if (deferNextDatabaseOperation) {
            deferNextDatabaseOperation = false
            deferredDatabaseOperation = operation
          } else {
            operation.run()
          }
        }.asCoroutineDispatcher(),
      ).build()
  private val store = RoomChatTranscriptCache(database = database)

  @Test
  fun privateCommandCachesOnlyCanonicalContent() =
    runTest {
      val safe = listOf(ChatMessageContent(type = "text", text = "[login code redacted]"))
      val message =
        ChatMessage(
          id = "pair-reply",
          role = "assistant",
          content = listOf(ChatMessageContent(type = "text", text = "synthetic-requester-code")),
          timestampMs = 1000,
          privateCommandRedactedContent = safe,
        )
      saveTranscript(listOf(message))
      assertEquals(safe, loadTranscript().single().content)
      assertEquals("synthetic-requester-code", message.content.single().text)
    }

  @Test
  fun completedHeadlinesMatchOnlineAndCachedInEachLocale() =
    runTest {
      val tools =
        listOf(
          ChatToolActivity("read", "read", "path: example.txt", "contents", false),
          ChatToolActivity("empty", "exec", "command: true", null, false),
          ChatToolActivity("failure", "exec", "command: false", "Command failed", true),
          ChatToolActivity("wrapper", "exec", null, "Wrapper output", false),
          ChatToolActivity("browser", "browser", null, "Opened page", false),
        )
      val messages =
        tools.flatMapIndexed { index, tool ->
          val activity = ChatAgentActivity("tool-$index", "tool", "end", tool.name, toolCallId = tool.toolCallId, status = if (tool.isError) "failed" else "completed", hideFromChannelProgress = tool.toolCallId == "wrapper")
          listOf(
            ChatMessage("call-$index", "assistant", listOf(ChatMessageContent(type = "toolCall", toolActivity = tool.copy(result = null, isError = false))), index * 2L),
            ChatMessage("result-$index", "toolresult", listOf(ChatMessageContent(type = "toolResult", toolActivity = tool)), index * 2L + 1, activity = listOf(activity)),
          )
        }
      saveTranscript(messages)
      val cached = loadTranscript()
      assertTrue(cached.all { it.activity == null })
      val labels = (RuntimeEnvironment.getApplication() as NodeApp).toolActivityLabels
      try {
        for ((locale, expected) in listOf("en" to "Read files, ran commands", "fr" to "Fichiers lus, commandes exécutées")) {
          NativeStringResources.setApplicationLocales(LocaleListCompat.forLanguageTags(locale))
          for (history in listOf(messages, cached)) {
            val group =
              prepareChatHistory(history, "main", "main")
                .buildTimeline(0, emptyList(), null)
                .items
                .filterIsInstance<ChatTimelineItem.ToolActivity>()
                .single()
            assertEquals(expected, completedToolGroupSummary(group, labels))
            assertEquals(
              "Command failed",
              group.tools
                .single { it.activity.toolCallId == "failure" }
                .activity.result,
            )
          }
        }
        NativeStringResources.setApplicationLocales(LocaleListCompat.forLanguageTags("en"))
        val metadataOnly = ChatMessage("metadata-only", "assistant", listOf(ChatMessageContent(type = "toolCall", toolActivity = tools[1])), 1, activity = listOf(ChatAgentActivity("metadata-only", "tool", "end", "Exec", toolCallId = "empty", status = "completed")))
        saveTranscript(listOf(metadataOnly))
        val headlines =
          listOf(listOf(metadataOnly), loadTranscript()).map { history ->
            val group =
              prepareChatHistory(history, "main", "main")
                .buildTimeline(0, emptyList(), null)
                .items
                .filterIsInstance<ChatTimelineItem.ToolActivity>()
                .single()
            completedToolGroupSummary(group, labels)
          }
        assertEquals("Metadata-only completion must not invent a recorded result", listOf("Commands", "Commands"), headlines)
      } finally {
        NativeStringResources.setApplicationLocales(LocaleListCompat.getEmptyLocaleList())
      }
    }

  @Test
  fun completedWorkKeepsExplicitAnswersAndUnresolvedErrorsAfterOfflineReload() =
    runTest {
      val controller =
        createChatController { method, _ ->
          if (method == "chat.history") {
            """{"messages":[
            {"role":"user","content":"Check the draft","timestamp":1000},
            {"role":"assistant","content":"Checking","phase":"commentary","timestamp":2000},
            {"role":"assistant","content":[{"type":"text","text":"Draft is ready","textSignature":"{\"v\":1,\"phase\":\"final_answer\"}"}],"timestamp":3000},
            {"role":"assistant","content":"Finishing notes","phase":"commentary","timestamp":4000},
            {"role":"assistant","content":"The follow-up failed","stopReason":"error","timestamp":5000}
          ]}"""
          } else {
            emptyChatGatewayResponse(method)
          }
        }
      controller.load("agent:main:dashboard:test")
      advanceUntilIdle()
      val live = controller.messages.value
      saveTranscript(live)
      for (history in listOf(live, loadTranscript())) {
        val timeline =
          prepareChatHistory(history, "agent:main:dashboard:test", "agent:main:main").buildTimeline(0, emptyList(), null)
        assertEquals(
          listOf("The follow-up failed", "Draft is ready", "Check the draft"),
          timeline.items.filterIsInstance<ChatTimelineItem.Message>().map {
            it.message.content
              .first()
              .text
          },
        )
        assertEquals(1, timeline.items.filterIsInstance<ChatTimelineItem.WorkedSummary>().size)
      }
    }

  @Test
  fun questionAskedWithoutWaitingStaysOutsideFoldedWorkAfterOfflineReload() =
    runTest {
      val controller =
        createChatController { method, _ ->
          if (method == "chat.history") {
            """{"messages":[
            {"role":"user","content":"Deploy the build","timestamp":1000},
            {"role":"assistant","content":"Looking at the build","openclawAsyncDelivery":{"itemId":"note-1"},"timestamp":2000},
            {"role":"assistant","content":"Where should I deploy?","openclawAsyncDelivery":{"itemId":"ask-1","questions":[{"title":"Where should I deploy?","options":["Staging","Production"]}]},"timestamp":3000},
            {"role":"assistant","content":"Running the tests meanwhile","timestamp":4000}
          ]}"""
          } else {
            emptyChatGatewayResponse(method)
          }
        }
      controller.load("agent:main:dashboard:test")
      advanceUntilIdle()
      val live = controller.messages.value
      saveTranscript(live)
      for (history in listOf(live, loadTranscript())) {
        val timeline =
          prepareChatHistory(history, "agent:main:dashboard:test", "agent:main:main").buildTimeline(0, emptyList(), null)
        assertEquals(
          listOf("Running the tests meanwhile", "Where should I deploy?", "Deploy the build"),
          timeline.items.filterIsInstance<ChatTimelineItem.Message>().map {
            it.message.content
              .single()
              .text
          },
        )
        assertEquals(1, timeline.items.filterIsInstance<ChatTimelineItem.WorkedSummary>().size)
      }
    }

  @After
  fun tearDown() {
    database.close()
  }

  private fun message(
    text: String,
    role: String = "user",
    timestampMs: Long? = 1L,
    idempotencyKey: String? = null,
    extraParts: List<ChatMessageContent> = emptyList(),
  ): ChatMessage =
    ChatMessage(
      id = "id-$text",
      role = role,
      content = listOf(ChatMessageContent(type = "text", text = text)) + extraParts,
      timestampMs = timestampMs,
      idempotencyKey = idempotencyKey,
    )

  private suspend fun saveTranscript(
    messages: List<ChatMessage>,
    gatewayId: String = "gateway-a",
    agentId: String = "main",
    sessionKey: String = "main",
  ) = store.saveTranscript(gatewayId, agentId, sessionKey, messages)

  private suspend fun loadTranscript(
    gatewayId: String = "gateway-a",
    agentId: String = "main",
    sessionKey: String = "main",
  ): List<ChatMessage> = store.loadTranscript(gatewayId, agentId, sessionKey)

  private suspend fun saveSessions(
    sessions: List<ChatSessionEntry>,
    gatewayId: String = "gateway-a",
    agentId: String = "main",
    retainedSessionKey: String? = null,
  ) = store.saveSessions(gatewayId, agentId, sessions, retainedSessionKey)

  private suspend fun loadSessions(
    gatewayId: String = "gateway-a",
    agentId: String = "main",
  ): List<ChatSessionEntry> = store.loadSessions(gatewayId, agentId)

  private fun CoroutineScope.cachedController(
    healthStarted: CompletableDeferred<Unit>? = null,
    releaseHealth: CompletableDeferred<Unit>? = null,
  ): ChatController {
    var historyRequests = 0
    var healthRequests = 0
    return createChatController(
      transcriptCache = store,
      cacheScope = { ChatCacheScope("gateway-a", 1) },
    ) { method, _ ->
      when (method) {
        "chat.history" -> {
          val text = if (++historyRequests == 1) "history A" else "history B"
          historyResponse("session-1", listOf(ReplayHistoryMessage("assistant", text, historyRequests.toLong())))
        }

        "health" -> {
          if (++healthRequests == 1) {
            healthStarted?.complete(Unit)
            releaseHealth?.await()
          }
          "{}"
        }

        "sessions.list" -> {
          """{"sessions":[{"key":"main"},{"key":"other"}]}"""
        }

        else -> {
          "{}"
        }
      }
    }
  }

  @Test
  fun toolOnlyAssistantKeepsUnknownUsageAfterOfflineReload() =
    runTest {
      val controller =
        createChatController(transcriptCache = store, cacheScope = { ChatCacheScope("gateway-a", 1) }) { method, _ ->
          when (method) {
            "chat.history" -> """{"sessionId":"session-1","sessionInfo":{"key":"main"},"messages":[{"role":"assistant","content":"older","usage":{"output":123}},{"role":"assistant","provider":"openai","model":"gpt-5.2","content":[{"type":"toolCall","id":"read-1","name":"read","arguments":{}}],"__openclaw":{"id":"entry-2"}}]}"""
            "sessions.list" -> error("list unavailable")
            else -> emptyChatGatewayResponse(method)
          }
        }
      controller.load("main")
      advanceUntilIdle()
      assertEquals(2, controller.messages.value.size)
      assertEquals(
        "read",
        controller.messages.value
          .last()
          .content
          .single()
          .toolActivity
          ?.name,
      )
      assertEquals(
        "entry-2",
        controller.messages.value
          .last()
          .entryId,
      )
      assertEquals(
        null,
        controller.messages.value
          .last()
          .usage,
      )

      val offline = createChatController(transcriptCache = store, cacheScope = { ChatCacheScope("gateway-a", 2) }) { _, _ -> error("offline") }
      offline.load("main")
      advanceUntilIdle()
      assertTrue(offline.messagesFromCache.value)
      assertEquals(
        null,
        offline.messages.value
          .last()
          .usage,
      )
      assertEquals(2, offline.messages.value.size)
      assertEquals(
        "read",
        offline.messages.value
          .last()
          .content
          .single()
          .toolActivity
          ?.name,
      )
    }

  @Test
  fun canonicalSessionInfoKeepsRequestedAliasTranscriptReachable() =
    runTest {
      val controller =
        createChatController(transcriptCache = store, cacheScope = { ChatCacheScope("gateway-a", 1) }) { method, _ ->
          when (method) {
            "chat.history" -> """{"sessionId":"alias-session","sessionInfo":{"key":"agent:main:review-alias"},"messages":[{"role":"assistant","content":"alias transcript"}]}"""
            "sessions.list" -> error("list unavailable")
            else -> emptyChatGatewayResponse(method)
          }
        }
      controller.load("review-alias", "main")
      advanceUntilIdle()
      assertEquals(
        "alias transcript",
        controller.messages.value
          .single()
          .content
          .single()
          .text,
      )
      assertEquals(listOf("alias transcript"), loadTranscript(sessionKey = "review-alias").map { it.content.single().text })
      assertEquals(listOf("review-alias"), loadSessions().map { it.key })
      assertTrue(loadTranscript(sessionKey = "agent:main:review-alias").isEmpty())
    }

  @Test
  fun fullHistoryUsageClearSurvivesOfflineReopenWithoutAListResponse() =
    runTest {
      saveSessions(listOf(ChatSessionEntry(key = "main", updatedAtMs = 1L, outputTokens = 840L)))
      saveTranscript(listOf(message("before", role = "assistant")))
      val controller =
        createChatController(transcriptCache = store, cacheScope = { ChatCacheScope("gateway-a", 1) }) { method, _ ->
          when (method) {
            "chat.history" -> {
              """{"sessionId":"session-1","messages":[{"role":"system","content":[],"__openclaw":{"kind":"compaction"}}],"sessionInfo":{"key":"main","totalTokens":24700,"totalTokensFresh":true,"contextTokens":272000}}"""
            }

            "sessions.list" -> {
              error("list unavailable")
            }

            else -> {
              emptyChatGatewayResponse(method)
            }
          }
        }
      controller.load("main")
      advanceUntilIdle()
      assertEquals(
        null,
        controller.sessions.value
          .single()
          .outputTokens,
      )

      val reopened =
        createChatController(transcriptCache = store, cacheScope = { ChatCacheScope("gateway-a", 2) }) { _, _ -> error("offline") }
      reopened.load("main")
      advanceUntilIdle()
      assertTrue(reopened.messagesFromCache.value)
      assertEquals(
        "compaction",
        reopened.messages.value
          .single()
          .transcriptMarker
          ?.kind,
      )
      assertEquals(
        null,
        reopened.sessions.value
          .single()
          .outputTokens,
      )
    }

  @Test
  fun oldHistoryPostPublicationHealthWaitCannotOverwriteNewerCachedTranscript() =
    runTest {
      val healthStarted = CompletableDeferred<Unit>()
      val releaseHealth = CompletableDeferred<Unit>()
      val controller = cachedController(healthStarted, releaseHealth)
      controller.onDisconnected("Reconnecting")
      controller.onGatewayConnected()
      runCurrent()
      assertTrue(healthStarted.isCompleted)
      assertEquals(listOf("history A"), controller.messages.value.map { it.content.single().text })

      controller.handleGatewayEvent("chat", chatTerminalPayload("main", "newer-run", seq = 1))
      runCurrent()
      assertEquals(listOf("history B"), controller.messages.value.map { it.content.single().text })
      assertEquals(listOf("history B"), loadTranscript().map { it.content.single().text })

      releaseHealth.complete(Unit)
      advanceUntilIdle()

      assertEquals(listOf("history B"), controller.messages.value.map { it.content.single().text })
      assertEquals(listOf("history B"), loadTranscript().map { it.content.single().text })
    }

  @Test
  fun queuedTranscriptWriteSurvivesSwitchToADifferentSession() =
    runTest {
      val controller = cachedController()
      // Hold the session-list Room operation while it owns the cache mutation queue.
      // Later reads can proceed, but transcript writes must wait across the session switch.
      deferNextDatabaseOperation = true
      controller.refreshSessions()
      runCurrent()
      val releaseSessionWrite = requireNotNull(deferredDatabaseOperation)

      controller.load("main")
      runCurrent()
      assertEquals(listOf("history A"), controller.messages.value.map { it.content.single().text })
      assertTrue(loadTranscript().isEmpty())

      controller.switchSession("other")
      runCurrent()
      assertEquals("other", controller.sessionKey.value)
      assertEquals(listOf("history B"), controller.messages.value.map { it.content.single().text })
      assertTrue(loadTranscript(sessionKey = "other").isEmpty())

      releaseSessionWrite.run()
      advanceUntilIdle()

      assertEquals(listOf("history B"), controller.messages.value.map { it.content.single().text })
      assertEquals(listOf("history A"), loadTranscript().map { it.content.single().text })
      assertEquals(listOf("history B"), loadTranscript(sessionKey = "other").map { it.content.single().text })
    }

  @Test
  fun transcriptRoundTripKeepsTextAndManagedReferencesWithoutBinaryParts() =
    runTest {
      val imagePart = ChatMessageContent(type = "image", mimeType = "image/png", fileName = "a.png", base64 = "AAAA")
      val managedImage =
        ChatMessageContent(
          type = "image",
          mimeType = "image/png",
          artifactId = "artifact_managed_image_11111111-1111-4111-8111-111111111111",
          url = "/api/chat/media/outgoing/main/11111111-1111-4111-8111-111111111111/full",
          alt = "Managed image",
        )
      saveTranscript(
        messages =
          listOf(
            message("hello", role = "user", timestampMs = 10, idempotencyKey = "run-1:user", extraParts = listOf(imagePart))
              .copy(sender = ChatMessageSender(name = "Alex (Slack)")),
            // Inline binary-only messages remain disposable and are skipped entirely.
            ChatMessage(id = "img", role = "user", content = listOf(imagePart), timestampMs = 11),
            ChatMessage(id = "managed", role = "assistant", content = listOf(managedImage), timestampMs = 11),
            message("world", role = "assistant", timestampMs = 12),
          ),
      )

      val loaded = loadTranscript()

      assertEquals(listOf("hello", null, "world"), loaded.map { it.content.single().text })
      assertTrue(loaded.all { message -> message.content.all { part -> part.base64 == null } })
      assertEquals(managedImage.artifactId, loaded[1].content.single().artifactId)
      assertEquals(listOf("user", "assistant", "assistant"), loaded.map { it.role })
      assertEquals(listOf(10L, 11L, 12L), loaded.map { it.timestampMs })
      assertEquals(listOf("run-1:user", null, null), loaded.map { it.idempotencyKey })
      assertEquals(listOf("Alex (Slack)", null, null), loaded.map { it.sender?.name })
    }

  @Test
  fun canonicalInboundPhotoSurvivesOfflineTranscriptReopen() =
    runTest {
      val source = "media://inbound/photo---af3c4068.jpg"
      val photo = ChatMessageContent(type = "image", mimeType = "image/jpeg", fileName = "photo.jpg", url = source)
      saveTranscript(messages = listOf(message("See attached.", role = "user", timestampMs = 10, extraParts = listOf(photo))))

      val content = loadTranscript().single().content
      assertEquals(listOf(ChatMessageContent(type = "text", text = "See attached."), photo), content)
      assertEquals(source, content.last().imageLoadKey())
    }

  @Test
  fun transcriptRoundTripKeepsManagedAudioVideoAndDocumentMetadata() =
    runTest {
      val audio =
        ChatMessageContent(
          type = "audio",
          mimeType = "audio/mpeg",
          fileName = "reply.mp3",
          artifactId = "artifact_managed_media_33333333-3333-4333-8333-333333333333",
          durationMs = 2_100,
        )
      val video =
        ChatMessageContent(
          type = "video",
          mimeType = "video/mp4",
          fileName = "demo.mp4",
          artifactId = "artifact_managed_media_44444444-4444-4444-8444-444444444444",
          durationMs = 5_300,
          playback = "transcode",
          width = 1920,
          height = 1080,
        )
      val userDocument =
        ChatMessageContent(
          type = "file",
          mimeType = "application/pdf",
          fileName = "proposal.pdf",
          artifactId = "artifact_managed_media_55555555-5555-4555-8555-555555555555",
          url = "/api/chat/media/outgoing/main/55555555-5555-4555-8555-555555555555/full",
          sizeBytes = 4_096,
        )
      val assistantDocument =
        ChatMessageContent(
          type = "file",
          mimeType = "text/plain",
          fileName = "summary.txt",
          url = "https://files.example/summary.txt",
          sizeBytes = 48,
        )
      val mixedText = ChatMessageContent(type = "text", text = "See attached.")
      saveTranscript(
        messages =
          listOf(
            ChatMessage(id = "audio", role = "assistant", content = listOf(audio), timestampMs = 10),
            ChatMessage(id = "video", role = "assistant", content = listOf(video), timestampMs = 11),
            ChatMessage(
              id = "user-document",
              role = "user",
              content = listOf(userDocument),
              timestampMs = 12,
              idempotencyKey = "run-document:user",
              entryId = "live-user-entry",
              sender = ChatMessageSender(name = "Alex (Slack)"),
            ),
            ChatMessage(id = "assistant-document", role = "assistant", content = listOf(assistantDocument), timestampMs = 13),
            ChatMessage(id = "user-mixed", role = "user", content = listOf(mixedText, userDocument), timestampMs = 14),
            ChatMessage(id = "assistant-mixed", role = "assistant", content = listOf(mixedText, assistantDocument), timestampMs = 15),
          ),
      )

      val loaded = loadTranscript()

      assertEquals(
        listOf(
          listOf(audio),
          listOf(video),
          listOf(userDocument),
          listOf(assistantDocument),
          listOf(mixedText, userDocument),
          listOf(mixedText, assistantDocument),
        ),
        loaded.map { it.content },
      )
      assertEquals(listOf("assistant", "assistant", "user", "assistant", "user", "assistant"), loaded.map { it.role })
      assertEquals("Alex (Slack)", loaded[2].sender?.name)
      assertEquals("run-document:user", loaded[2].idempotencyKey)
      assertTrue(loaded.all { it.entryId == null && it.content.all { part -> part.base64 == null } })
      assertTrue(loadTranscript(gatewayId = "gateway-b").isEmpty())
      assertTrue(loadTranscript(agentId = "other").isEmpty())
      assertTrue(loadTranscript(sessionKey = "other").isEmpty())
    }

  @Test
  fun transcribedVoiceNoteKeepsItsTranscriptQuoteAfterOfflineReopen() =
    runTest {
      // The cache dropped `transcribed`, so a cold offline open showed the raw echo.
      val voice =
        ChatMessageContent(
          type = "audio",
          mimeType = "audio/mp4",
          fileName = "voice-note-b9526ed8-69ef-44d1-ad36-0123456789ab.m4a",
          artifactId = "artifact_managed_media_66666666-6666-4666-8666-666666666666",
          durationMs = 5_000,
          transcribed = true,
        )
      val untranscribedVoice = voice.copy(artifactId = "artifact_managed_media_77777777-7777-4777-8777-777777777777", transcribed = false)
      val echo = ChatMessageContent(type = "text", text = "See attached.\n\uD83D\uDCDD \"hello\"")
      saveTranscript(
        messages =
          listOf(
            ChatMessage(id = "transcribed", role = "user", content = listOf(echo, voice), timestampMs = 10),
            ChatMessage(id = "authored", role = "user", content = listOf(echo, untranscribedVoice), timestampMs = 11),
          ),
      )

      val loaded = loadTranscript()

      assertEquals(listOf(true, false), loaded.map { message -> message.content.single { it.type == "audio" }.transcribed })
      val reopened = splitChatAttachmentMessage(loaded[0].content)
      assertEquals(listOf(voice), reopened.content)
      assertEquals("hello", reopened.transcript)
      assertEquals(null, splitChatAttachmentMessage(loaded[1].content).transcript)
    }

  @Test
  fun cachedAudioWithoutTheTranscribedKeyLoadsAsUntranscribed() =
    runTest {
      database.dao().insertMessages(
        listOf(
          CachedMessageEntity(
            gatewayId = "gateway-a",
            agentId = "main",
            sessionKey = "main",
            rowOrder = 0,
            role = "user",
            textPartsJson = """{"content":[{"type":"audio","mimeType":"audio/mp4","durationMs":5000}]}""",
            timestampMs = 10L,
            idempotencyKey = null,
          ),
        ),
      )

      val audio = loadTranscript().single().content.single()

      assertEquals(5_000L, audio.durationMs)
      assertEquals(false, audio.transcribed)
    }

  @Test
  fun transcriptRoundTripKeepsSystemNoticeMetadataIncludingMarkerOnlyRows() =
    runTest {
      val provenance =
        ChatMessageProvenance(
          kind = "internal_system",
          sourceTool = "restart-sentinel",
        )
      val marker =
        ChatTranscriptMarker(
          kind = "compaction",
          id = "checkpoint-1",
          tokensBefore = 42_500.0,
          tokensAfter = 2_000.0,
        )
      saveTranscript(
        messages =
          listOf(
            message("[System] Gateway restarted.").copy(provenance = provenance),
            ChatMessage(
              id = "marker-only",
              role = "system",
              content = emptyList(),
              timestampMs = 2L,
              transcriptMarker = marker,
            ),
          ),
      )

      val loaded = loadTranscript()

      assertEquals(2, loaded.size)
      assertEquals(provenance, loaded[0].provenance)
      assertEquals(marker, loaded[1].transcriptMarker)
      assertTrue(loaded[1].content.isEmpty())
    }

  @Test
  fun transcriptRoundTripKeepsObservedAssistantUsage() =
    runTest {
      val usage = ChatMessageUsage(input = 12_000, output = 300, cacheRead = 438_400)
      val cost = ChatMessageCost(input = 0.003, output = 0.018, cacheRead = 0.0015, total = 0.0225)
      saveTranscript(
        messages =
          listOf(
            message("Usage-backed reply").copy(
              role = "assistant",
              provider = "openai",
              model = "gpt-5.2",
              usage = usage,
              cost = cost,
              runId = "run-1",
              steerTargetRunId = "run-parent",
            ),
            message("Delivery copy").copy(
              role = "assistant",
              deliveryMirror = ChatDeliveryMirror(kind = "channel-final"),
              usage = ChatMessageUsage(input = 0, output = 0),
            ),
            message("discarded display text").copy(
              role = "assistant",
              content = emptyList(),
              provider = "anthropic",
              model = "claude-opus-4-1",
              usage = ChatMessageUsage(input = 7_500, output = 450),
              cost = ChatMessageCost(total = 0.031),
            ),
            message("Synthetic fallback").copy(role = "assistant", isSyntheticDisplay = true),
          ),
      )

      val loaded = loadTranscript()

      assertEquals("openai", loaded[0].provider)
      assertEquals("gpt-5.2", loaded[0].model)
      assertEquals(usage, loaded[0].usage)
      assertEquals(cost, loaded[0].cost)
      assertEquals("run-1", loaded[0].runId)
      assertEquals("run-parent", loaded[0].steerTargetRunId)
      assertEquals(ChatDeliveryMirror(kind = "channel-final"), loaded[1].deliveryMirror)
      assertEquals(ChatMessageUsage(input = 0, output = 0), loaded[1].usage)
      assertTrue(loaded[2].content.isEmpty())
      assertEquals(ChatMessageUsage(input = 7_500, output = 450), loaded[2].usage)
      assertEquals(ChatMessageCost(total = 0.031), loaded[2].cost)
      assertTrue(loaded[3].isSyntheticDisplay)
    }

  @Test
  fun legacyTranscriptRowsRemainReadable() =
    runTest {
      val encoded =
        listOf(
          """["legacy one","legacy two"]""",
          """[{"type":"text","text":"structured legacy"}]""",
          """{"content":[{"type":"text","text":"newer reply shape"}],"replyTo":{"target":"entry"}}""",
          """{"content":[],"provenance":{"kind":"internal_system","sourceTool":"restart-sentinel"},"__openclaw":{"kind":"compaction","id":"checkpoint-1","tokensBefore":42500.0,"tokensAfter":2000.0}}""",
          """{"content":[],"provenance":{"kind":"internal_system"},"__openclaw":{"kind":"compaction"}}""",
        )
      database.dao().insertMessages(
        encoded.mapIndexed { index, payload ->
          CachedMessageEntity(
            gatewayId = "gateway-a",
            agentId = "main",
            sessionKey = "main",
            rowOrder = index,
            role = "assistant",
            textPartsJson = payload,
            timestampMs = 10L + index,
            idempotencyKey = null,
          )
        },
      )

      val loaded = loadTranscript()

      assertEquals(listOf("legacy one", "legacy two"), loaded[0].content.map { it.text })
      assertEquals(listOf("structured legacy"), loaded[1].content.map { it.text })
      assertEquals(listOf("newer reply shape"), loaded[2].content.map { it.text })
      assertTrue(loaded.all { it.sender?.name == null && it.replyTo == null })
      assertEquals(ChatMessageProvenance("internal_system", "restart-sentinel"), loaded[3].provenance)
      assertEquals(ChatTranscriptMarker("compaction", "checkpoint-1", 42_500.0, 2_000.0), loaded[3].transcriptMarker)
      assertEquals(ChatMessageProvenance("internal_system"), loaded[4].provenance)
      assertEquals(ChatTranscriptMarker("compaction"), loaded[4].transcriptMarker)

      saveTranscript(messages = loaded)
      assertEquals(
        encoded.drop(3),
        database
          .dao()
          .messages("gateway-a", "main", "main")
          .drop(3)
          .map { it.textPartsJson },
      )
    }

  @Test
  fun lastDefaultOwnerIsGatewayScopedAndClearedWithItsCache() =
    runTest {
      store.saveLastDefaultAgentId("gateway-a", "agent-a")
      store.saveLastDefaultAgentId("gateway-b", "agent-b")

      assertEquals("agent-a", store.loadLastDefaultAgentId("gateway-a"))
      assertEquals("agent-b", store.loadLastDefaultAgentId("gateway-b"))

      store.clearGateway("gateway-a")

      assertEquals(null, store.loadLastDefaultAgentId("gateway-a"))
      assertEquals("agent-b", store.loadLastDefaultAgentId("gateway-b"))
    }

  @Test
  fun replyWithOnlyPluginRecommendationsSurvivesOfflineReopen() =
    runTest {
      val recommendation = ChatPluginRecommendation("ch_github", "GitHub", official = true)
      val content = listOf(ChatMessageContent(type = "clawhub", pluginRecommendation = recommendation))
      saveTranscript(messages = listOf(ChatMessage(id = "reply", role = "assistant", content = content, timestampMs = 1)))

      assertEquals(content, loadTranscript().single().content)
    }

  @Test
  fun transcriptRoundTripKeepsBoundedToolRowsAndDropsInternalRoles() =
    runTest {
      saveTranscript(
        messages =
          listOf(
            message("hello", role = "user"),
            ChatMessage(
              id = "tool-result",
              role = "toolresult",
              content =
                listOf(
                  ChatMessageContent(
                    type = "toolResult",
                    toolActivity = ChatToolActivity("call-1", "read", null, "bounded output", false),
                  ),
                ),
              timestampMs = 2,
            ),
            message("private reasoning", role = "internal"),
            message("visible plugin notice", role = "custom"),
            message("reply", role = "assistant"),
          ),
      )

      val loaded = loadTranscript()

      assertEquals(listOf("user", "toolresult", "custom", "assistant"), loaded.map { it.role })
      assertEquals(
        "bounded output",
        loaded[1]
          .content
          .single()
          .toolActivity
          ?.result,
      )
    }

  @Test
  fun transcriptWriteKeepsOnlyNewestBoundedMessages() =
    runTest {
      saveTranscript(
        messages = (0 until MAX_CACHED_MESSAGES_PER_SESSION + 50).map { index -> message("m$index", timestampMs = index.toLong()) },
      )

      val loadedTexts = loadTranscript().map { it.content.single().text }

      assertEquals(MAX_CACHED_MESSAGES_PER_SESSION, loadedTexts.size)
      assertEquals("m50", loadedTexts.first())
      assertEquals("m249", loadedTexts.last())
    }

  @Test
  fun transcriptProjectionStopsAfterNewestPersistableMessages() =
    runTest {
      val retained =
        (0 until MAX_CACHED_MESSAGES_PER_SESSION)
          .map { index ->
            message("retained-$index", idempotencyKey = "retained-$index")
          }.toMutableList()
      retained[0] = retained[0].copy(role = "assistant", content = emptyList())
      val marker = ChatTranscriptMarker(kind = "compaction", id = "checkpoint")
      retained[1] = retained[1].copy(role = "system", content = emptyList(), transcriptMarker = marker)
      val redacted = listOf(ChatMessageContent(type = "text", text = "[private reply]"))
      retained[2] = retained[2].copy(privateCommandRedactedContent = redacted)
      val messages =
        (0 until 1800).map { message("discarded-$it") } +
          retained.flatMapIndexed { index, retainedMessage ->
            listOf(
              retainedMessage,
              if (index % 2 == 0) message("ignored", role = "internal") else message(""),
            )
          }
      var visited = 0
      val counted =
        object : AbstractList<ChatMessage>() {
          override val size: Int get() = messages.size

          override fun get(index: Int): ChatMessage {
            visited++
            return messages[index]
          }
        }

      saveTranscript(counted)
      val loaded = loadTranscript()

      assertEquals(retained.map { it.idempotencyKey }, loaded.map { it.idempotencyKey })
      assertEquals(retained.map { it.role }, loaded.map { it.role })
      assertTrue(loaded[0].content.isEmpty())
      assertEquals(marker, loaded[1].transcriptMarker)
      assertEquals(redacted, loaded[2].content)
      assertEquals(retained.drop(3).map { it.content }, loaded.drop(3).map { it.content })
      assertEquals(MAX_CACHED_MESSAGES_PER_SESSION * 2, visited)
    }

  @Test
  fun sessionWriteEvictsBeyondBoundAndDropsOrphanedTranscripts() =
    runTest {
      saveTranscript(sessionKey = "session-10", messages = listOf(message("kept")))
      saveTranscript(sessionKey = "session-55", messages = listOf(message("evicted")))

      saveSessions(
        sessions =
          (0 until MAX_CACHED_SESSIONS + 10).map { index ->
            ChatSessionEntry(key = "session-$index", updatedAtMs = 1000L - index, displayName = "Session $index")
          },
      )

      val sessions = loadSessions()
      assertEquals(MAX_CACHED_SESSIONS, sessions.size)
      assertEquals("session-0", sessions.first().key)
      assertEquals("session-${MAX_CACHED_SESSIONS - 1}", sessions.last().key)
      assertEquals("Session 0", sessions.first().displayName)
      assertEquals(listOf("kept"), loadTranscript(sessionKey = "session-10").map { it.content.single().text })
      assertEquals(emptyList<ChatMessage>(), loadTranscript(sessionKey = "session-55"))
    }

  @Test
  fun sessionRoundTripKeepsRunMetadataAndColor() =
    runTest {
      saveSessions(
        sessions =
          listOf(
            ChatSessionEntry(
              key = "main",
              updatedAtMs = 20L,
              status = "done",
              color = "cyan",
              startedAt = 1_000L,
              endedAt = 5_000L,
              runtimeMs = 4_000L,
              outputTokens = 485L,
            ),
          ),
      )

      val loaded = loadSessions().single()

      assertEquals("done", loaded.status)
      assertEquals(1_000L, loaded.startedAt)
      assertEquals(5_000L, loaded.endedAt)
      assertEquals(4_000L, loaded.runtimeMs)
      assertEquals(485L, loaded.outputTokens)
      assertTrue(loaded.hasRunMetadata)
      assertEquals("cyan", loaded.color)

      saveTranscript(messages = listOf(message("new reply")))
      assertEquals("cyan", loadSessions().single().color)
      saveSessions(listOf(loaded.copy(color = null, hasColorMetadata = true)))
      assertEquals(null, loadSessions().single().color)
    }

  @Test
  fun sessionCacheDoesNotPersistDurableSessionIdentity() =
    runTest {
      saveSessions(
        sessions =
          listOf(
            ChatSessionEntry(
              key = "main",
              updatedAtMs = 20L,
              sessionId = "live-session-id",
            ),
          ),
      )

      assertEquals(null, loadSessions().single().sessionId)
    }

  @Test
  fun transcriptForSessionOutsideFullCachedListSurvivesEviction() =
    runTest {
      saveSessions(
        sessions =
          (0 until MAX_CACHED_SESSIONS).map { index ->
            ChatSessionEntry(key = "session-$index", updatedAtMs = 1000L - index)
          },
      )

      saveTranscript(sessionKey = "deep-session", messages = listOf(message("deep text")))

      assertEquals(listOf("deep text"), loadTranscript(sessionKey = "deep-session").map { it.content.single().text })
      val sessionKeys = loadSessions().map { it.key }
      assertEquals(MAX_CACHED_SESSIONS, sessionKeys.size)
      assertTrue(sessionKeys.contains("deep-session"))
    }

  @Test
  fun sessionCacheIsBoundedAcrossEveryAgentInOneGateway() =
    runTest {
      repeat(MAX_CACHED_SESSIONS + 1) { index ->
        saveTranscript(
          agentId = "agent-$index",
          messages = listOf(message("message-$index")),
        )
      }

      val cachedSessionCount =
        (0..MAX_CACHED_SESSIONS).sumOf { index ->
          loadSessions(agentId = "agent-$index").size
        }
      assertEquals(MAX_CACHED_SESSIONS, cachedSessionCount)
      assertTrue(loadTranscript(agentId = "agent-0").isEmpty())
      assertEquals(
        listOf("message-$MAX_CACHED_SESSIONS"),
        loadTranscript(agentId = "agent-$MAX_CACHED_SESSIONS")
          .map { it.content.single().text },
      )
    }

  @Test
  fun activeDeepTranscriptSurvivesSessionListRefresh() =
    runTest {
      val listedSessions =
        (0 until MAX_CACHED_SESSIONS).map { index ->
          ChatSessionEntry(key = "session-$index", updatedAtMs = 1000L - index)
        }
      saveSessions(sessions = listedSessions)
      saveTranscript(
        sessionKey = "deep-session",
        messages = listOf(message("deep text")),
      )

      saveSessions(
        sessions = listedSessions,
        retainedSessionKey = "deep-session",
      )

      assertEquals(MAX_CACHED_SESSIONS, loadSessions().size)
      assertTrue(loadSessions().any { it.key == "deep-session" })
      assertEquals(
        listOf("deep text"),
        loadTranscript(sessionKey = "deep-session").map { it.content.single().text },
      )
    }

  @Test
  fun completeSessionListRefreshDropsMissingDeepTranscript() =
    runTest {
      saveSessions(
        sessions = listOf(ChatSessionEntry(key = "deep-session", updatedAtMs = 1)),
      )
      saveTranscript(
        sessionKey = "deep-session",
        messages = listOf(message("deleted remotely")),
      )

      saveSessions(
        sessions = listOf(ChatSessionEntry(key = "main", updatedAtMs = 2)),
      )

      assertEquals(listOf("main"), loadSessions().map { it.key })
      assertTrue(loadTranscript(sessionKey = "deep-session").isEmpty())
    }

  @Test
  fun deleteSessionRemovesSessionRowAndTranscript() =
    runTest {
      saveSessions(
        sessions =
          listOf(
            ChatSessionEntry(key = "main", updatedAtMs = 1),
            ChatSessionEntry(key = "other", updatedAtMs = 2),
          ),
      )
      saveTranscript(messages = listOf(message("delete me")))
      saveTranscript(agentId = "other", messages = listOf(message("delete me too")))
      saveTranscript(sessionKey = "other", messages = listOf(message("keep me")))

      store.deleteSession("gateway-a", "main", "main")

      assertEquals(emptyList<ChatMessage>(), loadTranscript())
      assertEquals(listOf("delete me too"), loadTranscript(agentId = "other").map { it.content.single().text })
      assertEquals(listOf("other"), loadSessions().map { it.key })
      assertEquals(listOf("keep me"), loadTranscript(sessionKey = "other").map { it.content.single().text })
    }

  @Test
  fun transcriptsAreScopedToGatewayIdentity() =
    runTest {
      saveTranscript(messages = listOf(message("gateway a text")))
      saveSessions(listOf(ChatSessionEntry(key = "main", updatedAtMs = 1)))

      assertEquals(emptyList<ChatMessage>(), loadTranscript(gatewayId = "gateway-b"))
      assertEquals(emptyList<ChatSessionEntry>(), loadSessions(gatewayId = "gateway-b"))
      saveTranscript(gatewayId = "gateway-b", messages = listOf(message("gateway b text")))

      assertEquals(listOf("gateway a text"), loadTranscript().map { it.content.single().text })
      assertEquals(listOf("main"), loadSessions().map { it.key })
    }

  @Test
  fun blankGatewayIdentityDisablesReadsAndWrites() =
    runTest {
      saveTranscript(gatewayId = "", messages = listOf(message("must not persist")))
      saveSessions(listOf(ChatSessionEntry(key = "main", updatedAtMs = 1)), gatewayId = "")

      assertEquals(emptyList<ChatMessage>(), loadTranscript(gatewayId = ""))
      assertEquals(emptyList<ChatSessionEntry>(), loadSessions(gatewayId = ""))

      // Nothing was written under a fallback scope either.
      assertEquals(emptyList<ChatMessage>(), loadTranscript())
      assertEquals(emptyList<ChatSessionEntry>(), loadSessions())
    }

  @Test
  fun transcriptsAreScopedToAgentOwnership() =
    runTest {
      saveTranscript(agentId = "agent-a", sessionKey = "custom", messages = listOf(message("agent a text")))
      saveTranscript(agentId = "agent-b", sessionKey = "custom", messages = listOf(message("agent b text")))
      saveSessions(
        agentId = "agent-a",
        sessions = listOf(ChatSessionEntry(key = "agent-a-session", updatedAtMs = 1)),
        retainedSessionKey = "custom",
      )
      saveSessions(
        agentId = "agent-b",
        sessions = listOf(ChatSessionEntry(key = "agent-b-session", updatedAtMs = 2)),
        retainedSessionKey = "custom",
      )

      assertEquals(
        listOf("agent a text"),
        loadTranscript(agentId = "agent-a", sessionKey = "custom").map { it.content.single().text },
      )
      assertEquals(
        listOf("agent b text"),
        loadTranscript(agentId = "agent-b", sessionKey = "custom").map { it.content.single().text },
      )
      assertEquals(listOf("agent-a-session", "custom"), loadSessions(agentId = "agent-a").map { it.key })
      assertEquals(listOf("agent-b-session", "custom"), loadSessions(agentId = "agent-b").map { it.key })
    }
}
