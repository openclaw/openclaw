package ai.openclaw.app.chat

import ai.openclaw.app.ui.chat.ChatTimelineItem
import ai.openclaw.app.ui.chat.buildTimeline
import ai.openclaw.app.ui.chat.prepareChatHistory
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class ChatControllerMessageIdentityTest {
  @Test
  fun reconcileMessageIdsKeepsCanonicalEntryIdentityFromReload() {
    val previous =
      textMessage(id = "stable-compose-id", role = "user", text = "hello", timestampMs = 10)
    val incoming = previous.copy(id = "temporary-id", entryId = "canonical-entry")

    val reconciled = reconcileMessageIds(listOf(previous), listOf(incoming)).single()

    assertEquals("stable-compose-id", reconciled.id)
    assertEquals("canonical-entry", reconciled.entryId)
  }

  @Test
  fun distinctCanonicalEntriesCannotCollapseOnIdenticalTextAndTimestamp() {
    val first = textMessage("first-ui", "assistant", "same", 10, entryId = "first")
    val second = first.copy(id = "second-ui", entryId = "second")
    assertEquals(listOf("first-ui", "second-ui"), reconcileMessageIds(listOf(first), listOf(first, second)).map { it.id })
    assertEquals("first-ui", reconcileMessageIds(listOf(first), listOf(first.copy(id = "new", content = listOf(ChatMessageContent(text = "changed"))))).single().id)
  }

  private val json = Json { ignoreUnknownKeys = true }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun completedRecapAnchorSurvivesReturningToTheSameEntry() =
    runTest {
      val key = "agent:main:conversation-a"

      fun completedHistory(entryId: String) =
        """{"sessionInfo":{"key":"$key","status":"done","endedAt":1000},
           "messages":[{"role":"assistant","content":"Done","timestamp":1000,"__openclaw":{"id":"$entryId"}}]}"""
      var history = """{"messages":[],"inFlightRun":{"runId":"run-1"}}"""
      val controller = createScriptedChatController { respond("chat.history") { history } }
      controller.switchSession(key)
      runCurrent()
      history = completedHistory("entry-1")
      controller.handleGatewayEvent("chat", chatTerminalPayload(key, "run-1", seq = 1, assistantText = "Done"))
      runCurrent()
      val settled = requireNotNull(controller.transcriptAnchor.value?.completedNewestItemId)

      history = """{"messages":[]}"""
      controller.switchSession("agent:main:conversation-b")
      runCurrent()
      history = completedHistory("entry-1")
      controller.switchSession(key)
      runCurrent()
      assertEquals(settled, controller.transcriptAnchor.value?.newestItemId)

      history = completedHistory("entry-2")
      controller.refresh()
      runCurrent()
      assertNotEquals(settled, requireNotNull(controller.transcriptAnchor.value?.newestItemId))
    }

  @Test
  fun parseChatMessageContentsReadsGatewayStringContent() {
    val obj =
      json
        .parseToJsonElement(
          """
          {"role":"user","content":"Hello","idempotencyKey":"run-1:user"}
          """.trimIndent(),
        ).jsonObject

    val content = parseChatMessageContents(obj)

    assertEquals(listOf(ChatMessageContent(type = "text", text = "Hello")), content)
  }

  @Test
  fun parseChatMessageContentsFallsBackToTopLevelText() {
    val obj =
      json
        .parseToJsonElement(
          """
          {"role":"assistant","text":"Hi there"}
          """.trimIndent(),
        ).jsonObject

    val content = parseChatMessageContents(obj)

    assertEquals(listOf(ChatMessageContent(type = "text", text = "Hi there")), content)
  }

  @Test
  fun parseChatMessageUsageAndCostKeepObservedCanonicalBuckets() {
    val obj =
      json
        .parseToJsonElement(
          """
          {
            "cost": {"input": 0.003, "output": 0.018, "cacheRead": 0.001, "cacheWrite": 0, "total": 0.022},
            "usage": {"input": 12000, "output_tokens": 300, "cacheRead": 438400, "cost": {"input": 99}}
          }
          """.trimIndent(),
        ).jsonObject

    assertEquals(ChatMessageUsage(input = 12_000, output = 300, cacheRead = 438_400), parseChatMessageUsage(obj))
    assertEquals(
      ChatMessageCost(input = 0.003, output = 0.018, cacheRead = 0.001, cacheWrite = 0.0, total = 0.022),
      parseChatMessageCost(obj),
    )
    assertEquals(
      ChatMessageCost(output = 0.02),
      parseChatMessageCost(json.parseToJsonElement("""{"usage":{"cost":{"output":0.02}}}""").jsonObject),
    )
    assertEquals(
      ChatMessageCost(input = 0.01),
      parseChatMessageCost(
        json.parseToJsonElement("""{"cost":{"input":0.01},"usage":{"cost":{"output":99}}}""").jsonObject,
      ),
    )
    assertEquals(null, parseChatMessageUsage(json.parseToJsonElement("""{"usage":{"input":-1}}""").jsonObject))
    assertEquals(null, parseChatMessageCost(json.parseToJsonElement("""{"cost":{"input":-1}}""").jsonObject))
  }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun liveHistoryKeepsAmbiguousInputAliasesUnknown() =
    runTest {
      val cases =
        listOf("inputTokens", "input_tokens", "promptTokens", "prompt_tokens").map { alias ->
          """{"$alias":100,"cacheRead":80,"output":4}""" to ChatMessageUsage(output = 4, cacheRead = 80)
        } +
          listOf(
            """{"prompt_tokens":100,"completion_tokens":4}""" to ChatMessageUsage(output = 4),
            """{"input":20,"prompt_tokens":100,"cacheRead":80,"output":4}""" to ChatMessageUsage(input = 20, output = 4, cacheRead = 80),
            """{"input":0,"input_tokens":100,"cacheRead":100,"output":4}""" to ChatMessageUsage(input = 0, output = 4, cacheRead = 100),
          )
      val history =
        cases
          .mapIndexed { index, (usage, _) ->
            """{"role":"assistant","content":"reply-$index","usage":$usage}"""
          }.joinToString(",")
      val controller =
        ChatController(
          scope = this,
          commandOutbox = this.createChatCommandOutbox(),
          cacheScope = { ChatCacheScope("gateway-test", 1L) },
          json = json,
          requestGateway = { method, _ ->
            if (method == "chat.history") """{"messages":[$history]}""" else emptyChatGatewayResponse(method)
          },
        )

      controller.load("main")
      advanceUntilIdle()

      assertEquals(cases.map { it.second }, controller.messages.value.map { it.usage })
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun liveHistoryKeepsOnlyExplicitBooleanTurnBoundaries() =
    runTest {
      val controller =
        ChatController(
          scope = this,
          commandOutbox = this.createChatCommandOutbox(),
          cacheScope = { ChatCacheScope("gateway-test", 1L) },
          json = json,
          requestGateway = { method, _ ->
            if (method == "chat.history") {
              """{"messages":[
            {"role":"assistant","content":"first","__openclaw":{"turnBoundary":true}},
            {"role":"assistant","content":"second","__openclaw":{"turnBoundary":false}},
            {"role":"assistant","content":"third","__openclaw":{"turnBoundary":"true"}},
            {"role":"assistant","content":"fourth","__openclaw":{"turnBoundary":null}},
            {"role":"assistant","content":"legacy"}
          ]}"""
            } else {
              emptyChatGatewayResponse(method)
            }
          },
        )
      controller.load("main")
      advanceUntilIdle()
      assertEquals(listOf(true, false, false, false, false), controller.messages.value.map { it.turnBoundary })
    }

  @Test
  fun managedImagesParticipateInMessageIdentity() {
    fun message(artifactId: String) =
      ChatMessage(
        id = artifactId,
        role = "assistant",
        content =
          listOf(
            ChatMessageContent(
              type = "image",
              artifactId = artifactId,
              url = "/api/chat/media/outgoing/main/$artifactId/full",
              mimeType = "image/png",
            ),
          ),
        timestampMs = 1,
      )

    assertNotEquals(
      messageIdentityKey(message("artifact_managed_image_11111111-1111-4111-8111-111111111111")),
      messageIdentityKey(message("artifact_managed_image_22222222-2222-4222-8222-222222222222")),
    )
  }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun liveHistoryDropsInternalRoleRows() =
    runTest {
      val controller =
        ChatController(
          scope = this,
          commandOutbox = this.createChatCommandOutbox(),
          cacheScope = { ChatCacheScope("gateway-test", 1L) },
          json = json,
          requestGateway = { method, _ ->
            if (method == "chat.history") {
              """
              {
                "messages": [
                  { "role": "user", "content": "hello", "senderLabel": "  Alex (Slack)  ", "idempotencyKey": "fallback:user", "__openclaw": { "runId": " canonical:user ", "steerTargetRunId": " active-run " } },
                  { "role": "user", "content": "numeric sender", "senderLabel": 42, "idempotencyKey": " fallback:user " },
                  { "role": "user", "content": "boolean sender", "senderLabel": true, "runId": 42, "__openclaw": { "steerTargetRunId": true } },
                  { "role": "user", "content": "blank sender", "senderLabel": "  " },
                  { "role": "user", "content": "null sender", "senderLabel": null },
                  { "role": "toolResult", "__openclaw": { "id": "tool-result" }, "tool_use_id": "call-1", "toolName": "read", "content": "bounded tool output" },
                  { "role": "internal", "text": "private reasoning" },
                  { "role": "custom", "content": "visible plugin notice" },
                  { "role": "Assistant", "__openclaw": { "id": "answer" }, "content": "reply", "senderLabel": "Spoofed sender" }
                ],
                "activity": [
                  { "messageId": "tool-result", "items": [] },
                  { "messageId": "answer", "items": [{ "itemId": "tool:read", "kind": "tool", "phase": "end", "title": "Read", "status": "blocked" }] }
                ]
              }
              """.trimIndent()
            } else {
              emptyChatGatewayResponse(method)
            }
          },
        )

      controller.load("main")
      advanceUntilIdle()

      assertEquals(
        listOf("user", "user", "user", "user", "user", "toolresult", "custom", "assistant"),
        controller.messages.value.map { it.role },
      )
      assertEquals(
        listOf("hello", "numeric sender", "boolean sender", "blank sender", "null sender", null, "visible plugin notice", "reply"),
        controller.messages.value.map { it.content.single().text },
      )
      assertEquals(null, controller.messages.value[0].activity)
      assertEquals(emptyList<Any>(), controller.messages.value[5].activity)
      assertEquals(
        "blocked",
        controller.messages.value
          .last()
          .activity
          ?.single()
          ?.status,
      )
      assertEquals("canonical", controller.messages.value[0].runId)
      assertEquals("active-run", controller.messages.value[0].steerTargetRunId)
      assertEquals("fallback", controller.messages.value[1].runId)
      assertEquals(null, controller.messages.value[2].runId)
      assertEquals(null, controller.messages.value[2].steerTargetRunId)
      assertEquals(
        "bounded tool output",
        controller.messages.value[5]
          .content
          .single()
          .toolActivity
          ?.result,
      )
      assertEquals(
        "read",
        controller.messages.value[5]
          .content
          .single()
          .toolActivity
          ?.name,
      )
      assertEquals(
        "call-1",
        controller.messages.value[5]
          .content
          .single()
          .toolActivity
          ?.toolCallId,
      )
      assertEquals(listOf("Alex (Slack)", null, null, null, null, null, null, null), controller.messages.value.map { it.senderLabel })
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun historyPreservesBrowserSelectionFromTopLevelToolResults() =
    runTest {
      val controller =
        ChatController(
          scope = this,
          commandOutbox = this.createChatCommandOutbox(),
          cacheScope = { ChatCacheScope("gateway-test", 1L) },
          json = json,
          requestGateway = { method, _ ->
            if (method == "chat.history") {
              """{"messages":[{"role":"toolResult","toolName":"browser","toolCallId":"browser-1","content":"Opened travel page","details":{"browserTab":{"target":"host","profile":"openclaw","targetId":"t1","url":"https://example.test/travel"}}}]}"""
            } else {
              emptyChatGatewayResponse(method)
            }
          },
        )
      controller.load("main")
      advanceUntilIdle()
      assertEquals(
        ChatBrowserTab("host", null, "openclaw", "t1", "https://example.test/travel", null),
        controller.messages.value
          .single()
          .content
          .single()
          .toolActivity
          ?.browserTab,
      )
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun liveHistoryDecodesSystemNoticeMetadataWithoutChangingRoles() =
    runTest {
      val controller =
        ChatController(
          scope = this,
          commandOutbox = this.createChatCommandOutbox(),
          cacheScope = { ChatCacheScope("gateway-test", 1L) },
          json = json,
          requestGateway = { method, _ ->
            if (method == "chat.history") {
              """
              {
                "messages": [
                  {
                    "role": "user",
                    "content": "[System] Continue the interrupted turn.",
                    "provenance": {
                      "kind": "internal_system",
                      "sourceTool": "main_session_restart_recovery"
                    }
                  },
                  {
                    "role": "system",
                    "content": "Compaction",
                    "__openclaw": {
                      "kind": "compaction",
                      "id": "checkpoint-1",
                      "tokensBefore": 900000.5,
                      "tokensAfter": 24700.25
                    }
                  }
                ]
              }
              """.trimIndent()
            } else {
              emptyChatGatewayResponse(method)
            }
          },
        )

      controller.load("main")
      advanceUntilIdle()

      val messages = controller.messages.value
      assertEquals(listOf("user", "system"), messages.map { it.role })
      assertEquals(
        ChatMessageProvenance(
          kind = "internal_system",
          sourceTool = "main_session_restart_recovery",
        ),
        messages[0].provenance,
      )
      assertEquals(
        ChatTranscriptMarker(
          kind = "compaction",
          id = "checkpoint-1",
          tokensBefore = 900000.5,
          tokensAfter = 24700.25,
        ),
        messages[1].transcriptMarker,
      )
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun projectMoveNoteDrawsAsDividerInsteadOfReply() =
    runTest {
      val controller =
        ChatController(
          scope = this,
          commandOutbox = this.createChatCommandOutbox(),
          cacheScope = { ChatCacheScope("gateway-test", 1L) },
          json = json,
          requestGateway = { method, _ ->
            if (method == "chat.history") {
              """
              {
                "messages": [
                  {
                    "role": "custom",
                    "customType": "openclaw.project-move",
                    "display": true,
                    "content": "Moved to the Billing project",
                    "details": { "projectName": "Billing" },
                    "__openclaw": { "id": "move-1" }
                  }
                ]
              }
              """.trimIndent()
            } else {
              emptyChatGatewayResponse(method)
            }
          },
        )

      controller.load("main")
      advanceUntilIdle()

      val items =
        prepareChatHistory(controller.messages.value, "main", mainSessionKey = "main")
          .buildTimeline(0, emptyList(), null)
          .items
      assertEquals(listOf("Moved to the Billing project"), items.map { (it as? ChatTimelineItem.SystemDivider)?.label })
    }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun liveHistoryKeepsDeliveryMirrorAndUsageMetadataSeparate() =
    runTest {
      val controller =
        ChatController(
          scope = this,
          commandOutbox = this.createChatCommandOutbox(),
          cacheScope = { ChatCacheScope("gateway-test", 1L) },
          json = json,
          requestGateway = { method, _ ->
            if (method == "chat.history") {
              """
              {
                "messages": [
                  {
                    "role": "assistant",
                    "content": "real reply",
                    "usage": {"input": 12000, "output": 300}
                  },
                  {
                    "role": "assistant",
                    "content": "delivery copy",
                    "openclawDeliveryMirror": {"kind": "channel-final"},
                    "usage": {"input": 0, "output": 0}
                  }
                ]
              }
              """.trimIndent()
            } else {
              emptyChatGatewayResponse(method)
            }
          },
        )

      controller.load("main")
      advanceUntilIdle()

      assertEquals(
        ChatDeliveryMirror(kind = "channel-final"),
        controller.messages.value
          .last()
          .deliveryMirror,
      )
      assertEquals(
        listOf(ChatMessageUsage(input = 12_000, output = 300), ChatMessageUsage(input = 0, output = 0)),
        controller.messages.value.map { it.usage },
      )
    }

  @Test
  fun reconcileMessageIdsReusesMatchingIdsAcrossHistoryReload() {
    val previous =
      listOf(
        textMessage(id = "msg-1", role = "assistant", text = "hello", timestampMs = 1000L),
        textMessage(id = "msg-2", role = "user", text = "hi", timestampMs = 2000L),
      )

    val incoming =
      listOf(
        textMessage(id = "new-1", role = "assistant", text = "hello", timestampMs = 1000L),
        textMessage(id = "new-2", role = "user", text = "hi", timestampMs = 2000L),
      )

    val reconciled = reconcileMessageIds(previous = previous, incoming = incoming)

    assertEquals(listOf("msg-1", "msg-2"), reconciled.map { it.id })
  }

  @Test
  fun reconcileMessageIdsLeavesNewMessagesUntouched() {
    val previous =
      listOf(
        textMessage(id = "msg-1", role = "assistant", text = "hello", timestampMs = 1000L),
      )

    val incoming =
      listOf(
        textMessage(id = "new-1", role = "assistant", text = "hello", timestampMs = 1000L),
        textMessage(id = "new-2", role = "assistant", text = "new reply", timestampMs = 3000L),
      )

    val reconciled = reconcileMessageIds(previous = previous, incoming = incoming)

    assertEquals("msg-1", reconciled[0].id)
    assertEquals("new-2", reconciled[1].id)
    assertNotEquals(reconciled[0].id, reconciled[1].id)
  }

  @Test
  fun reconcileMessageIdsPreservesOptimisticVoiceNoteDuration() {
    val previous =
      ChatMessage(
        id = "local-user",
        role = "user",
        content =
          listOf(
            ChatMessageContent(type = "text", text = "See attached."),
            ChatMessageContent(type = "audio", mimeType = "audio/mp4", fileName = "voice-note.m4a", durationMs = 4_321L),
          ),
        timestampMs = 1_000L,
        idempotencyKey = "run:user",
      )
    val incoming =
      previous.copy(
        id = "gateway-user",
        content = previous.content.map { it.copy(durationMs = null) },
      )

    val reconciled = reconcileMessageIds(previous = listOf(previous), incoming = listOf(incoming)).single()

    assertEquals("local-user", reconciled.id)
    assertEquals(4_321L, reconciled.content[1].durationMs)
  }

  @Test
  fun reconcileMessageIdsPreservesMultipleVoiceNoteDurationsInOrder() {
    val previous =
      ChatMessage(
        id = "local-user",
        role = "user",
        content =
          listOf(
            ChatMessageContent(type = "text", text = "See attached."),
            ChatMessageContent(type = "audio", mimeType = "audio/mp4", fileName = "first.m4a", durationMs = 1_000L),
            ChatMessageContent(type = "audio", mimeType = "audio/mp4", fileName = "second.m4a", durationMs = 2_000L),
          ),
        timestampMs = 1_000L,
        idempotencyKey = "run:user",
      )
    val incoming =
      previous.copy(
        id = "gateway-user",
        content =
          listOf(
            ChatMessageContent(type = "text", text = "See attached."),
            ChatMessageContent(type = "audio", mimeType = "audio/x-m4a", fileName = "stored-a.m4a"),
            ChatMessageContent(type = "audio", mimeType = "audio/x-m4a", fileName = "stored-b.m4a"),
          ),
      )

    val reconciled = reconcileMessageIds(previous = listOf(previous), incoming = listOf(incoming)).single()

    assertEquals(listOf(1_000L, 2_000L), reconciled.content.drop(1).map { it.durationMs })
  }

  @Test
  fun pendingSendPreservesCanonicalActivityOrder() {
    val anchor = textMessage("anchor", "assistant", "Started", 1000L)
    val activity =
      textMessage("activity", "assistant", "Finished", 4000L).copy(
        displayPosition = ChatHistoryPosition("source", 4, ChatHistoryActivityPosition(1, "task", 0)),
      )
    val later = textMessage("later", "assistant", "Another reply", 2000L)
    val pending = textMessage("pending", "user", "Sending", 3000L)
    val merged = mergeOptimisticMessages(listOf(anchor, activity, later), listOf(pending))
    assertEquals(listOf("anchor", "activity", "later", "pending"), merged.map { it.id })
  }

  @Test
  fun mergeOptimisticMessagesKeepsOutgoingUserTurnWhenHistoryOmitsIt() {
    val optimistic =
      textMessage(id = "local-user", role = "user", text = "Testing testing 1 2 3", timestampMs = 1000L)
    val assistant =
      textMessage(id = "remote-assistant", role = "assistant", text = "Received.", timestampMs = 2000L)

    val merged = mergeOptimisticMessages(incoming = listOf(assistant), optimistic = listOf(optimistic))

    assertEquals(listOf("local-user", "remote-assistant"), merged.map { it.id })
  }

  @Test
  fun retainUnmatchedOptimisticMessagesKeepsOutgoingUserTurnWhenHistoryOmitsIt() {
    val optimistic =
      textMessage(id = "local-user", role = "user", text = "Testing testing 1 2 3", timestampMs = 1000L)
    val assistant =
      textMessage(id = "remote-assistant", role = "assistant", text = "Received.", timestampMs = 2000L)

    val retained = retainUnmatchedOptimisticMessages(incoming = listOf(assistant), optimistic = listOf(optimistic))

    assertEquals(listOf("local-user"), retained.map { it.id })
  }

  @Test
  fun retainUnmatchedOptimisticMessagesDropsGatewayPersistedUserTurn() {
    val optimistic =
      textMessage(id = "local-user", role = "user", text = "hello", timestampMs = 1000L, idempotencyKey = "run-1:user")
    val remoteUser = optimistic.copy(id = "remote-user", timestampMs = 500L)

    val retained = retainUnmatchedOptimisticMessages(incoming = listOf(remoteUser), optimistic = listOf(optimistic))

    assertEquals(emptyList<String>(), retained.map { it.id })
  }

  @Test
  fun retainUnmatchedOptimisticMessagesKeepsDistinctIdempotencyKey() {
    val optimistic =
      textMessage(id = "local-user", role = "user", text = "hello", timestampMs = 1000L, idempotencyKey = "run-2:user")
    val remoteUser = optimistic.copy(id = "remote-user", timestampMs = 2000L, idempotencyKey = "run-1:user")

    val retained = retainUnmatchedOptimisticMessages(incoming = listOf(remoteUser), optimistic = listOf(optimistic))

    assertEquals(listOf("local-user"), retained.map { it.id })
  }

  @Test
  fun mergeOptimisticMessagesDoesNotDuplicateHistoryTurns() {
    val user =
      textMessage(id = "local-user", role = "user", text = "hello", timestampMs = 1000L)
    val remoteUser = user.copy(id = "remote-user")

    val merged = mergeOptimisticMessages(incoming = listOf(remoteUser), optimistic = listOf(user))

    assertEquals(listOf("remote-user"), merged.map { it.id })
  }

  @Test
  fun mergeOptimisticMessagesDoesNotDuplicateGatewayPersistedUserTurnWithDifferentTimestamp() {
    val optimistic =
      textMessage(id = "local-user", role = "user", text = "hello", timestampMs = 1000L)
    val remoteUser = optimistic.copy(id = "remote-user", timestampMs = 2000L)

    val merged = mergeOptimisticMessages(incoming = listOf(remoteUser), optimistic = listOf(optimistic))

    assertEquals(listOf("remote-user"), merged.map { it.id })
  }

  @Test
  fun mergeOptimisticMessagesKeepsRepeatedOptimisticTurnWhenHistoryOnlyHasOneMatch() {
    val first =
      textMessage(id = "local-user-1", role = "user", text = "hello", timestampMs = 1000L)
    val second = first.copy(id = "local-user-2", timestampMs = 1100L)
    val remoteUser = first.copy(id = "remote-user", timestampMs = 2000L)

    val merged = mergeOptimisticMessages(incoming = listOf(remoteUser), optimistic = listOf(first, second))

    assertEquals(listOf("local-user-2", "remote-user"), merged.map { it.id })
  }

  @Test
  fun mergeOptimisticMessagesDoesNotConsumeOlderIdenticalHistoryTurn() {
    val optimistic =
      textMessage(id = "local-user", role = "user", text = "ok", timestampMs = 2000L)
    val oldHistoryUser = optimistic.copy(id = "remote-old-user", timestampMs = 1000L)

    val merged = mergeOptimisticMessages(incoming = listOf(oldHistoryUser), optimistic = listOf(optimistic))

    assertEquals(listOf("remote-old-user", "local-user"), merged.map { it.id })
  }

  private fun textMessage(
    id: String,
    role: String,
    text: String,
    timestampMs: Long?,
    idempotencyKey: String? = null,
    entryId: String? = null,
  ): ChatMessage =
    ChatMessage(
      id = id,
      role = role,
      content = listOf(ChatMessageContent(text = text)),
      timestampMs = timestampMs,
      idempotencyKey = idempotencyKey,
      entryId = entryId,
    )
}
