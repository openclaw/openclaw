package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatAgentActivity
import ai.openclaw.app.chat.ChatDiffStat
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.chat.ChatMessageProvenance
import ai.openclaw.app.chat.ChatOutboxItem
import ai.openclaw.app.chat.ChatOutboxStatus
import ai.openclaw.app.chat.ChatPendingToolCall
import ai.openclaw.app.chat.ChatToolActivity
import ai.openclaw.app.chat.ChatTranscriptMarker
import ai.openclaw.app.chat.OUTBOX_OWNER_CHANGED_ERROR
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ChatTimelineTest {
  @Test
  fun toolPreambleDoesNotReplaceTheFinishedReply() {
    val answer = "Take the train."
    val preamble = textMessage("work", "assistant", "Checking trains.").copy(runId = "a", toolUse = true)
    assertFalse(preamble.isAssistantAnswer(answer))
    assertTrue(preamble.copy(phase = "final_answer").isAssistantAnswer(answer))
    assertFalse(preamble.isAssistantAnswer())
    assertTrue(preamble.isAssistantAnswer(finalText = "Checking trains."))
    assertFalse(preamble.copy(phase = "commentary").isAssistantAnswer("Checking trains."))
  }

  @Test
  fun restoredReplyStaysWithItsProgressWhenThePromptIsOutsideThePage() {
    val progress = textMessage("work", "assistant", "Checking trains").copy(phase = "commentary", runId = "run-a")
    val next = textMessage("b", "user", "Tickets").copy(runId = "run-b")

    fun order(
      rows: List<ChatMessage>,
      prompt: ChatMessage? = null,
    ): List<String> {
      val history = prepareChatHistory(rows, "agent:main:reader", mainSessionKey = "main")
      val timeline = history.buildTimeline(1, emptyList(), "Take the train", activeRunId = "run-b", streamLive = false, replyPrompt = prompt, replyRunId = "run-a")
      return timeline.items.asReversed().map(::chatTimelineItemKey)
    }

    val expected = listOf("message:work", "stream", "message:b", "thinking")
    assertEquals(expected, order(listOf(progress, next)))
    assertEquals(expected, order(listOf(progress, next), prompt = next))
    val original = textMessage("a", "user", "Route").copy(runId = "run-a")
    assertEquals(listOf("message:a", "stream", "message:b", "thinking"), order(listOf(original, next)))
    val page = prepareChatHistory(listOf(next), "agent:main:reader", mainSessionKey = "main")
    val restoredPrompt = page.promptForReply("run-a", "run-a")
    assertEquals(null, restoredPrompt)
    assertEquals(listOf("stream", "message:b", "thinking"), order(listOf(next), restoredPrompt))
    val old = textMessage("old", "assistant", "Earlier answer")
    assertEquals(listOf("message:a", "message:old", "stream", "message:b", "thinking"), order(listOf(original.copy(runId = "old"), old, next)))
    val work = textMessage("lookup", "assistant", "Checking ticket prices").copy(runId = "run-b", toolUse = true)
    assertEquals(listOf("stream", "message:b", "message:lookup", "thinking"), order(listOf(next, work)))
    val earlier = listOf(original.copy(runId = "old"), old)
    val commentary = work.copy(toolUse = false, phase = "commentary")
    assertEquals(listOf("message:a", "message:old", "stream", "message:b", "message:lookup", "thinking"), order(earlier + next + commentary))
    assertEquals(listOf("message:b", "message:lookup", "stream", "thinking"), order(listOf(next, work.copy(toolUse = false, phase = "final_answer"))))
    val divider = textMessage("divider", "system", "Compaction").copy(transcriptMarker = ChatTranscriptMarker("compaction", "saved"))
    assertEquals(listOf("stream", "message:b", "divider:compaction:saved", "message:lookup", "thinking"), order(listOf(next, divider, work)))
    assertEquals(listOf("stream", "thinking"), order(emptyList()))
  }

  @Test
  fun finishedReplyFollowsItsRunAcrossCompaction() {
    val prompt = textMessage("a", "user", "Route").copy(runId = "run-a")
    val divider = textMessage("divider", "system", "Compaction").copy(transcriptMarker = ChatTranscriptMarker("compaction", "saved"))
    val progress = textMessage("work", "assistant", "Checking trains").copy(phase = "commentary", runId = "run-a")
    val next = textMessage("b", "user", "Tickets").copy(runId = "run-b")

    fun order(work: ChatMessage): List<String> {
      val history = prepareChatHistory(listOf(prompt, divider, work, next), "agent:main:reader", mainSessionKey = "main")
      val timeline = history.buildTimeline(0, emptyList(), "Take the train", streamLive = false, replyPrompt = prompt, replyRunId = "run-a")
      return timeline.items.asReversed().map(::chatTimelineItemKey)
    }

    assertEquals(listOf("message:a", "divider:compaction:saved", "message:work", "stream", "message:b"), order(progress))
    assertEquals(listOf("message:a", "stream", "divider:compaction:saved", "message:work", "message:b"), order(progress.copy(runId = "run-b")))
    val call = ChatToolActivity("lookup", "read", null, "Timetable", false)
    val tool = ChatMessage("tool", "toolresult", listOf(ChatMessageContent(type = "toolResult", toolActivity = call)), 1, runId = "run-a")
    assertEquals(listOf("message:a", "divider:compaction:saved", "tools:divider", "stream", "message:b"), order(tool))
  }

  @Test
  fun finishedReplyFollowsSteeringAndItsWorkButPrecedesAnotherRun() {
    val prompt = textMessage("a", "user", "Route").copy(runId = "run-a")
    val messages =
      listOf(
        prompt,
        textMessage("work", "assistant", "Checking the timetable").copy(phase = "commentary"),
        textMessage("steer", "user", "Avoid ferries").copy(steerTargetRunId = "run-a"),
        textMessage("continued", "assistant", "Checking trains").copy(phase = "commentary"),
        textMessage("b", "user", "Tickets").copy(runId = "run-b"),
        textMessage("other", "user", "Two adults").copy(steerTargetRunId = "run-b"),
      )
    val history = prepareChatHistory(messages, "agent:main:reader", mainSessionKey = "main")
    val timeline = history.buildTimeline(1, emptyList(), "Take the train", activeRunId = "run-b", streamLive = false, replyPrompt = prompt, replyRunId = "run-a")
    assertEquals(
      listOf("message:a", "message:work", "message:steer", "message:continued", "stream", "message:b", "message:other", "thinking"),
      timeline.items.asReversed().map(::chatTimelineItemKey),
    )
  }

  @Test
  fun finishedReplyFollowsItsProgressAndPrecedesTheNextTurn() {
    val messages =
      listOf(
        textMessage("a", "user", "Route").copy(idempotencyKey = "send-a"),
        textMessage("work", "assistant", "Checking the timetable").copy(phase = "commentary"),
        textMessage("b", "user", "Tickets").copy(entryId = "send-a"),
        textMessage("c", "user", "Times"),
      )
    val history = prepareChatHistory(messages, "agent:main:reader", mainSessionKey = "main")
    val local = messages.first().copy(id = "optimistic")
    val timeline = history.buildTimeline(1, emptyList(), "Take the ferry", streamLive = false, replyPrompt = local)
    assertEquals(
      listOf("a", "work", "Take the ferry", "b", "c"),
      timeline.items.asReversed().mapNotNull {
        when (it) {
          is ChatTimelineItem.Message -> it.message.id
          is ChatTimelineItem.StreamingAssistant -> it.text
          else -> null
        }
      },
    )
  }

  @Test
  fun preparedQuietHistoryKeepsRawDetailsAndUnknownOutcomes() {
    val quiet = ChatToolActivity("wait", "process", "action: poll", "raw result", false)
    val unknown = ChatAgentActivity("tool:unknown", "tool", "end", "Outcome unknown", toolCallId = "unknown")
    val messages =
      listOf(
        ChatMessage("call", "assistant", listOf(ChatMessageContent(type = "toolCall", toolActivity = quiet.copy(result = null))), 0, activity = listOf(unknown.copy(itemId = "tool:wait", toolCallId = "wait", phase = "start", title = "Process", status = "running"))),
        ChatMessage("quiet", "assistant", listOf(ChatMessageContent(type = "toolResult", toolActivity = quiet)), 1, activity = emptyList()),
        ChatMessage("unknown", "assistant", listOf(ChatMessageContent(type = "toolResult", toolActivity = quiet.copy(toolCallId = "unknown"))), 2, activity = listOf(unknown)),
      )
    val group =
      prepareChatHistory(messages, "agent:main:main", mainSessionKey = "agent:main:main")
        .buildTimeline(0, emptyList(), null)
        .items
        .filterIsInstance<ChatTimelineItem.ToolActivity>()
        .single()
    assertTrue(group.tools.all { it.activity.activityPrepared })
    assertEquals(listOf("raw result", "raw result"), group.tools.map { it.activity.result })
    assertEquals("Outcome unknown", completedToolGroupSummary(group.tools.map { it.activity }))
    assertEquals(
      null,
      group.tools
        .first()
        .activity.activity,
    )
    val legacyResult = messages.map { if (it.id == "quiet") it.copy(activity = null) else it }
    val legacyGroup =
      prepareChatHistory(legacyResult, "agent:main:main", mainSessionKey = "agent:main:main")
        .buildTimeline(0, emptyList(), null)
        .items
        .filterIsInstance<ChatTimelineItem.ToolActivity>()
        .single()
    assertEquals(
      "Process",
      legacyGroup.tools
        .map { it.activity }
        .first()
        .activity
        ?.title,
    )
  }

  @Test
  fun groupsContiguousToolOnlyMessagesWithoutSwallowingAssistantText() {
    val call = ChatToolActivity("call-1", "read", "path: README.md", null, false)
    val result = ChatToolActivity("call-1", "read", null, "contents", false)
    val messages =
      listOf(
        textMessage(id = "assistant-before", role = "assistant", text = "I will inspect it."),
        ChatMessage("call", "assistant", listOf(ChatMessageContent(type = "toolCall", toolActivity = call)), 2),
        ChatMessage("result", "toolresult", listOf(ChatMessageContent(type = "toolResult", toolActivity = result)), 3),
        textMessage(id = "assistant-after", role = "assistant", text = "Done."),
      )

    val timeline = prepareChatHistory(messages, "agent:main:telegram:direct:projection", mainSessionKey = "agent:main:main").buildTimeline(0, emptyList(), null)

    assertEquals(
      listOf("message:assistant-after", "tools:root", "message:assistant-before"),
      timeline.items.map(::chatTimelineItemKey),
    )
    val group = timeline.items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    assertEquals(listOf(ChatToolActivity("call-1", "read", "path: README.md", "contents", false)), group.tools.map { it.activity })
  }

  @Test
  fun resultOnlyUserRowsStayWithTheirCallsUntilTheUserWritesAgain() {
    fun tool(
      row: String,
      role: String,
      type: String,
      call: String,
      at: Long,
    ) = ChatMessage(row, role, listOf(ChatMessageContent(type = type, toolActivity = ChatToolActivity(call, "exec", null, call.takeIf { type == "toolResult" }, false))), at)
    val messages =
      listOf(
        tool("call-a", "assistant", "toolCall", "a", 1),
        tool("call-b", "assistant", "toolCall", "b", 2),
        tool("result-b", "user", "toolResult", "b", 3),
        tool("result-a", "user", "toolResult", "a", 4),
        tool("call-c", "assistant", "toolCall", "c", 5),
        textMessage(id = "typed", role = "user", text = "next"),
        tool("late-c", "user", "toolResult", "c", 7),
      )

    val groups =
      prepareChatHistory(messages, "agent:main:main", mainSessionKey = "agent:main:main")
        .buildTimeline(0, emptyList(), null)
        .items
        .filterIsInstance<ChatTimelineItem.ToolActivity>()
        .map { group -> group.tools.map { it.activity.toolCallId to it.activity.result } }

    assertEquals(listOf(listOf("c" to "c"), listOf("a" to "a", "b" to "b", "c" to null)), groups)
  }

  @Test
  fun mixedAssistantMessageKeepsVisibleTextBesideItsToolGroup() {
    val mixed =
      ChatMessage(
        id = "mixed",
        role = "assistant",
        content =
          listOf(
            ChatMessageContent(type = "text", text = "Checking now."),
            ChatMessageContent(type = "toolCall", toolActivity = ChatToolActivity("call-1", "exec", "command: pwd", null, false)),
          ),
        timestampMs = 1,
        entryId = "mixed",
        truncated = true,
      )

    val timeline = prepareChatHistory(listOf(mixed), "agent:main:main", mainSessionKey = "agent:main:main").buildTimeline(0, emptyList(), null)

    assertEquals(listOf("tools:root", "message:mixed"), timeline.items.map(::chatTimelineItemKey))
    assertTrue((timeline.items[1] as ChatTimelineItem.Message).message.matchesFullRead(mixed))
    assertEquals(
      "Checking now.",
      (timeline.items[1] as ChatTimelineItem.Message)
        .message.content
        .filter { it.toolActivity == null }
        .single()
        .text,
    )
  }

  @Test
  fun completedToolResultChangesLatestContentVersion() {
    fun timeline(result: String) =
      prepareChatHistory(
        messages =
          listOf(
            ChatMessage(
              "result",
              "toolresult",
              listOf(ChatMessageContent(type = "toolResult", toolActivity = ChatToolActivity("call-1", "exec", null, result, false))),
              1,
            ),
          ),
        sessionKey = "agent:main:main",
        mainSessionKey = "agent:main:main",
      ).buildTimeline(
        pendingRunCount = 0,
        pendingToolCalls = emptyList(),
        streamingAssistantText = null,
      )

    assertTrue(timeline("partial").latestContentVersion != timeline("complete").latestContentVersion)
  }

  @Test
  fun completedToolMetadataChangesOnlyTheLiveEdgeVersion() {
    val original = ChatToolActivity("call-1", "exec", "command: pwd", "output", false)

    fun toolMessage(tool: ChatToolActivity) =
      ChatMessage(
        "result",
        "toolresult",
        listOf(ChatMessageContent(type = "toolResult", toolActivity = tool)),
        1,
      )

    fun timeline(history: List<ChatMessage>) = prepareChatHistory(history, "agent:main:main", mainSessionKey = "agent:main:main").buildTimeline(0, emptyList(), null)
    val originalVersion = timeline(listOf(toolMessage(original))).latestContentVersion
    val final = textMessage(id = "final", role = "assistant", text = "Done.")
    val historyVersion = timeline(listOf(toolMessage(original), final)).latestContentVersion
    for (changed in listOf(
      original.copy(detail = "command: ls"),
      original.copy(isError = true),
      original.copy(arguments = buildJsonObject { put("command", "pwd") }),
    )) {
      assertTrue(originalVersion != timeline(listOf(toolMessage(changed))).latestContentVersion)
      assertEquals(historyVersion, timeline(listOf(toolMessage(changed), final)).latestContentVersion)
    }
  }

  @Test
  fun hiddenTurnBoundaryChangesTheLiveEdgeVersion() {
    val message = textMessage(id = "reply", role = "assistant", text = "Completed")
    val original = prepareChatHistory(listOf(message), "agent:main:main", mainSessionKey = "agent:main:main").buildTimeline(0, emptyList(), null)
    val changed = prepareChatHistory(listOf(message.copy(turnBoundary = true)), "agent:main:main", mainSessionKey = "agent:main:main").buildTimeline(0, emptyList(), null)
    assertTrue(original.latestContentVersion != changed.latestContentVersion)
  }

  @Test
  fun canonicalReplacementPreservesAnIdempotencyBackedUserAnchor() {
    val optimistic = textMessage(id = "optimistic", role = "user", text = "Send this").copy(idempotencyKey = "input:user")
    val canonical = optimistic.copy(id = "canonical", content = listOf(ChatMessageContent(text = "Canonical text")), timestampMs = 2)
    val first = prepareChatHistory(listOf(optimistic), "agent:main:main", mainSessionKey = "agent:main:main").buildTimeline(0, emptyList(), null)
    val second = prepareChatHistory(listOf(canonical), "agent:main:main", mainSessionKey = "agent:main:main").buildTimeline(0, emptyList(), null)
    assertEquals(first.latestUserMessageVersion, second.latestUserMessageVersion)
    assertTrue(second.containsUserMessageVersion(requireNotNull(first.latestUserMessageVersion)))
    assertTrue(first.latestContentVersion != second.latestContentVersion)
  }

  @Test
  fun activeRunAnchorsNewestUserPromptInsteadOfThinkingRow() {
    val user = textMessage(id = "user-1", role = "user", text = "hello")

    val timeline =
      prepareChatHistory(listOf(user), "agent:main:main", mainSessionKey = "agent:main:main").buildTimeline(
        pendingRunCount = 1,
        pendingToolCalls = emptyList(),
        streamingAssistantText = null,
      )

    assertEquals(listOf("thinking", "message:user-1"), timeline.items.map(::chatTimelineItemKey))
    assertEquals(1, timeline.readAnchorIndex)
    assertEquals(0, timeline.latestContentIndex)
    assertEquals("user-1", timeline.latestUserMessageId)
  }

  @Test
  fun activeRunAnchorsNewestUserPromptWhileAssistantStreams() {
    val olderAssistant = textMessage(id = "assistant-1", role = "assistant", text = "previous")
    val user = textMessage(id = "user-1", role = "user", text = "next")
    val tool =
      ChatPendingToolCall(
        toolCallId = "tool-1",
        name = "memory.search",
        startedAtMs = 1000L,
      )

    val timeline =
      prepareChatHistory(listOf(olderAssistant, user), "agent:main:main", mainSessionKey = "agent:main:main").buildTimeline(
        pendingRunCount = 1,
        pendingToolCalls = listOf(tool),
        streamingAssistantText = "streaming",
      )

    assertEquals(
      listOf("stream", "tools:user-1", "thinking", "message:user-1", "message:assistant-1"),
      timeline.items.map(::chatTimelineItemKey),
    )
    assertEquals(3, timeline.readAnchorIndex)
    assertEquals(0, timeline.latestContentIndex)
    assertEquals("user-1", timeline.latestUserMessageId)
  }

  @Test
  fun finishedRunKeepsLatestUserPromptAsReaderAnchor() {
    val user = textMessage(id = "user-1", role = "user", text = "hello")
    val assistant = textMessage(id = "assistant-1", role = "assistant", text = "done")

    val timeline =
      prepareChatHistory(listOf(user, assistant), "agent:main:main", mainSessionKey = "agent:main:main").buildTimeline(
        pendingRunCount = 0,
        pendingToolCalls = emptyList(),
        streamingAssistantText = null,
      )

    assertEquals(listOf("message:assistant-1", "message:user-1"), timeline.items.map(::chatTimelineItemKey))
    assertEquals(1, timeline.readAnchorIndex)
    assertEquals(0, timeline.latestContentIndex)
    assertEquals("user-1", timeline.latestUserMessageId)
  }

  @Test
  fun internalSystemMessagesBecomeOrderedNoticesWithExactSourceToolMatching() {
    val messages =
      listOf(
        textMessage(id = "user-1", role = "user", text = "before"),
        textMessage(id = "recovery", role = "user", text = "[System] Continue the interrupted turn.")
          .copy(
            timestampMs = 10L,
            provenance = ChatMessageProvenance("internal_system", "main_session_restart_recovery"),
          ),
        textMessage(id = "restart", role = "user", text = "[System] Gateway restarted during update.")
          .copy(
            timestampMs = 11L,
            provenance = ChatMessageProvenance("internal_system", "restart-sentinel"),
          ),
        textMessage(id = "fallback", role = "user", text = "[System] Keep the raw fallback copy.")
          .copy(
            timestampMs = 12L,
            provenance = ChatMessageProvenance("internal_system", "session-companion"),
          ),
        textMessage(id = "near-match", role = "user", text = "[System] Exact matching matters.")
          .copy(
            timestampMs = 13L,
            provenance = ChatMessageProvenance("internal_system", " restart-sentinel"),
          ),
        textMessage(id = "assistant-1", role = "assistant", text = "after"),
      )

    val timeline =
      prepareChatHistory(messages, "agent:main:main", mainSessionKey = "agent:main:main").buildTimeline(
        pendingRunCount = 0,
        pendingToolCalls = emptyList(),
        streamingAssistantText = null,
      )

    assertEquals(
      listOf(
        "message:assistant-1",
        "system-notice:13:4",
        "system-notice:12:3",
        "system-notice:11:2",
        "system-notice:10:1",
        "message:user-1",
      ),
      timeline.items.map(::chatTimelineItemKey),
    )
    val notices = timeline.items.filterIsInstance<ChatTimelineItem.SystemNotice>().asReversed()
    assertEquals(
      listOf(
        "System · restart recovery" to
          "Turn interrupted by a gateway restart — asked the agent to resume and finish the response.",
        "System · gateway restarted" to "Gateway restarted during update.",
        "System" to "Keep the raw fallback copy.",
        "System" to "Exact matching matters.",
      ),
      notices.map { it.label to it.body },
    )
    assertEquals("user-1", timeline.latestUserMessageId)
  }

  @Test
  fun claudeHarnessContextIsHiddenButOtherInternalSystemNoticesRemain() {
    val messages =
      listOf(
        textMessage(id = "user-1", role = "user", text = "before"),
        textMessage(
          id = "harness",
          role = "user",
          text = "[System] This session is being continued from a previous conversation that ran out of context.",
        ).copy(
          timestampMs = 10L,
          provenance = ChatMessageProvenance("internal_system", "cli_harness_context"),
        ),
        textMessage(id = "restart", role = "user", text = "[System] Gateway restarted during update.")
          .copy(
            timestampMs = 11L,
            provenance = ChatMessageProvenance("internal_system", "restart-sentinel"),
          ),
        textMessage(id = "assistant-1", role = "assistant", text = "after"),
      )

    val timeline =
      prepareChatHistory(messages, "agent:main:main", mainSessionKey = "agent:main:main").buildTimeline(
        pendingRunCount = 0,
        pendingToolCalls = emptyList(),
        streamingAssistantText = null,
      )

    assertEquals(
      listOf(
        "message:assistant-1",
        "system-notice:11:2",
        "message:user-1",
      ),
      timeline.items.map(::chatTimelineItemKey),
    )
    val notices = timeline.items.filterIsInstance<ChatTimelineItem.SystemNotice>()
    assertEquals(listOf("System · gateway restarted" to "Gateway restarted during update."), notices.map { it.label to it.body })
  }

  @Test
  fun hiddenHarnessContextKeepsCompletedWorkBoundaryBetweenTextReplies() {
    val messages =
      listOf(
        textMessage(id = "q-1", role = "user", text = "summarize the release"),
        textMessage(id = "reply-1", role = "assistant", text = "First imported reply."),
        textMessage(
          id = "harness",
          role = "user",
          text = "[System] This session is being continued from a previous conversation that ran out of context.",
        ).copy(
          timestampMs = 10L,
          provenance = ChatMessageProvenance("internal_system", "cli_harness_context"),
        ),
        textMessage(id = "reply-2", role = "assistant", text = "Second imported reply."),
      )

    val items =
      prepareChatHistory(messages, "agent:main:main", mainSessionKey = "agent:main:main")
        .buildTimeline(0, emptyList(), null)
        .items

    assertTrue(items.none { it is ChatTimelineItem.WorkedSummary })
    assertEquals(
      listOf("message:reply-2", "message:reply-1", "message:q-1"),
      items.map(::chatTimelineItemKey),
    )
  }

  @Test
  fun transcriptMarkersBecomeStableDividersAndUnknownKindsStayHidden() {
    val compaction =
      textMessage(id = "compaction", role = "system", text = "Compaction")
        .copy(
          transcriptMarker =
            ChatTranscriptMarker(
              kind = "compaction",
              id = "checkpoint-1",
              tokensBefore = 900_000.5,
              tokensAfter = 24_700.25,
            ),
        )
    val unknown =
      textMessage(id = "unknown", role = "system", text = "Unknown")
        .copy(transcriptMarker = ChatTranscriptMarker("reset ", "unknown-1", null, null))
    val plainSystem = textMessage(id = "plain-system", role = "system", text = "Maintenance begins soon")
    val reset =
      textMessage(id = "reset", role = "system", text = "Reset")
        .copy(transcriptMarker = ChatTranscriptMarker("reset", "reset-1", null, null))

    val timeline =
      prepareChatHistory(
        messages =
          listOf(
            textMessage(id = "user-1", role = "user", text = "before"),
            compaction,
            plainSystem,
            unknown,
            reset,
            textMessage(id = "assistant-1", role = "assistant", text = "after"),
          ),
        sessionKey = "agent:main:main",
        mainSessionKey = "agent:main:main",
      ).buildTimeline(
        pendingRunCount = 0,
        pendingToolCalls = emptyList(),
        streamingAssistantText = null,
      )

    assertEquals(
      listOf(
        "message:assistant-1",
        "divider:reset:reset-1",
        "message:plain-system",
        "divider:compaction:checkpoint-1",
        "message:user-1",
      ),
      timeline.items.map(::chatTimelineItemKey),
    )
    assertEquals(
      "system",
      timeline.items
        .filterIsInstance<ChatTimelineItem.Message>()[1]
        .message.role,
    )
    val dividers = timeline.items.filterIsInstance<ChatTimelineItem.SystemDivider>()
    assertEquals(
      ChatTimelineItem.SystemDivider(
        key = "divider:reset:reset-1",
        kind = SystemDividerKind.Reset,
        label = "Session reset",
        secondary = "The earlier conversation was cleared.",
      ),
      dividers[0],
    )
    assertEquals("saved 875.3k tokens", dividers[1].metric)
    assertEquals(SystemDividerKind.Compaction, dividers[1].kind)

    val rebuilt =
      prepareChatHistory(listOf(compaction, reset), "agent:main:main", mainSessionKey = "agent:main:main").buildTimeline(
        pendingRunCount = 0,
        pendingToolCalls = emptyList(),
        streamingAssistantText = null,
      )
    assertEquals(
      listOf("divider:reset:reset-1", "divider:compaction:checkpoint-1"),
      rebuilt.items.map(::chatTimelineItemKey),
    )
  }

  @Test
  fun compactionMetricsRequireFiniteDecreasingTokenCounts() {
    val markers =
      listOf(
        ChatTranscriptMarker("compaction", "valid", 1_000.9, 200.0),
        ChatTranscriptMarker("compaction", "equal", 1_000.0, 1_000.0),
        ChatTranscriptMarker("compaction", "infinite", Double.POSITIVE_INFINITY, 1.0),
      )
    val timeline =
      prepareChatHistory(
        messages =
          markers.mapIndexed { index, marker ->
            textMessage(id = "marker-$index", role = "system", text = "Compaction").copy(transcriptMarker = marker)
          },
        sessionKey = "agent:main:main",
        mainSessionKey = "agent:main:main",
      ).buildTimeline(
        pendingRunCount = 0,
        pendingToolCalls = emptyList(),
        streamingAssistantText = null,
      )

    val metrics =
      timeline.items
        .filterIsInstance<ChatTimelineItem.SystemDivider>()
        .associate { it.key to it.metric }
    assertEquals("saved 800 tokens", metrics["divider:compaction:valid"])
    assertEquals(null, metrics["divider:compaction:equal"])
    assertEquals(null, metrics["divider:compaction:infinite"])
  }

  @Test
  fun finishedTurnRecapUsesNewestSlotWithoutChangingReaderAnchorRow() {
    val user = textMessage(id = "user-1", role = "user", text = "hello")
    val assistant = textMessage(id = "assistant-1", role = "assistant", text = "done")
    val timeline =
      prepareChatHistory(listOf(user, assistant), "agent:main:main", mainSessionKey = "agent:main:main").buildTimeline(
        pendingRunCount = 0,
        pendingToolCalls = emptyList(),
        streamingAssistantText = null,
      )

    val withRecap = timeline.withTurnRecap(TurnRecap(runtimeMs = 2_000L, outputTokens = 10L))

    assertEquals(
      listOf("turn-recap", "message:assistant-1", "message:user-1"),
      withRecap.items.map(::chatTimelineItemKey),
    )
    assertEquals(0, withRecap.latestContentIndex)
    assertEquals(2, withRecap.readAnchorIndex)
    assertEquals("user-1", withRecap.latestUserMessageId)
  }

  @Test
  fun emptyTimelineHasNoScrollTarget() {
    val timeline =
      prepareChatHistory(emptyList(), "agent:main:main", mainSessionKey = "agent:main:main").buildTimeline(
        pendingRunCount = 0,
        pendingToolCalls = emptyList(),
        streamingAssistantText = null,
      )

    assertEquals(emptyList<String>(), timeline.items.map(::chatTimelineItemKey))
    assertEquals(null, timeline.readAnchorIndex)
    assertEquals(null, timeline.latestContentIndex)
    assertEquals(null, timeline.latestUserMessageId)
  }

  @Test
  fun outboxRowsHideOnceTheirUserTurnIsVisibleAsAMessage() {
    val visible =
      ChatOutboxItem(
        id = "visible-row",
        sessionKey = "main",
        text = "still queued",
        thinkingLevel = "off",
        createdAtMs = 1,
        status = ChatOutboxStatus.Queued,
        retryCount = 0,
        lastError = null,
        ownerAgentId = "main",
      )
    val consumed =
      visible.copy(
        id = "consumed-row",
        status = ChatOutboxStatus.Accepted,
        createdAtMs = 2,
      )
    val optimisticCopy =
      textMessage(id = "m1", role = "user", text = "sent already")
        .copy(idempotencyKey = "consumed-row:user")

    val filtered =
      outboxItemsForSession(
        items = listOf(visible, consumed),
        sessionKey = "main",
        mainSessionKey = "agent:work:main",
        ownerAgentId = "main",
        messages = listOf(optimisticCopy),
      )

    // A row whose turn already renders as a message never shows a second bubble.
    assertEquals(listOf("visible-row"), filtered.map { it.id })
  }

  @Test
  fun outboxRowsStayWithTheirAgentOwner() {
    val mainOwner =
      ChatOutboxItem(
        id = "main-row",
        sessionKey = "shared",
        text = "main",
        thinkingLevel = "off",
        createdAtMs = 1,
        status = ChatOutboxStatus.Queued,
        retryCount = 0,
        lastError = null,
        ownerAgentId = "main",
      )
    val otherOwner = mainOwner.copy(id = "other-row", text = "other", ownerAgentId = "other")
    val migratedOwnerless = mainOwner.copy(id = "legacy-row", text = "legacy", ownerAgentId = null)

    val filtered =
      outboxItemsForSession(
        items = listOf(mainOwner, otherOwner, migratedOwnerless),
        sessionKey = "shared",
        mainSessionKey = "agent:main:device",
        ownerAgentId = "main",
      )

    assertEquals(listOf("main-row"), filtered.map { it.id })
  }

  @Test
  fun unreachableRowsRenderOnlyInTheNeutralRecoverySection() {
    val ownerless =
      ChatOutboxItem(
        id = "legacy-row",
        sessionKey = "shared",
        text = "legacy private text",
        thinkingLevel = "off",
        createdAtMs = 1,
        status = ChatOutboxStatus.Failed,
        retryCount = 0,
        lastError = "owner unknown",
        ownerAgentId = null,
      )
    assertEquals(listOf(ownerless), outboxItemsForRecovery(listOf(ownerless)))

    val timeline =
      prepareChatHistory(emptyList(), "agent:main:main", mainSessionKey = "agent:main:main").buildTimeline(
        pendingRunCount = 0,
        pendingToolCalls = emptyList(),
        streamingAssistantText = null,
        recoveryOutboxItems = listOf(ownerless),
      )

    assertEquals(
      listOf("outbox-recovery:legacy-row", "outbox-recovery-header"),
      timeline.items.map(::chatTimelineItemKey),
    )
  }

  @Test
  fun parkedMainAliasRowRemainsReachableForRecovery() {
    val captured =
      ChatOutboxItem(
        id = "captured-main",
        sessionKey = "main",
        text = "park me",
        thinkingLevel = "off",
        createdAtMs = 1,
        status = ChatOutboxStatus.Failed,
        retryCount = 0,
        lastError = OUTBOX_OWNER_CHANGED_ERROR,
        ownerAgentId = "agent-a",
      )

    assertEquals(listOf(captured), outboxItemsForRecovery(listOf(captured)))
    assertTrue(
      outboxItemsForSession(
        items = listOf(captured),
        sessionKey = "main",
        mainSessionKey = "agent:agent-a:device",
        ownerAgentId = "agent-a",
      ).isEmpty(),
    )
  }

  @Test
  fun validForeignMainAliasRowStaysHiddenUntilItsCapturedOwnerIsCurrent() {
    val captured =
      ChatOutboxItem(
        id = "captured-main",
        sessionKey = "main",
        text = "keep private",
        thinkingLevel = "off",
        createdAtMs = 1,
        status = ChatOutboxStatus.Queued,
        retryCount = 0,
        lastError = null,
        ownerAgentId = "agent-a",
      )

    assertTrue(outboxItemsForRecovery(listOf(captured)).isEmpty())
  }

  @Test
  fun foreignCustomAliasRowStaysHiddenUntilItsCapturedOwnerIsCurrent() {
    val captured =
      ChatOutboxItem(
        id = "captured-custom",
        sessionKey = "custom-alias",
        text = "park me",
        thinkingLevel = "off",
        createdAtMs = 1,
        status = ChatOutboxStatus.Failed,
        retryCount = 0,
        lastError = "owner changed",
        ownerAgentId = "agent-a",
      )

    assertTrue(outboxItemsForRecovery(listOf(captured)).isEmpty())
  }

  @Test
  fun agentQualifiedRowMovesToRecoveryWhenItsCapturedOwnerDisagrees() {
    val mismatched =
      ChatOutboxItem(
        id = "mismatched-owner",
        sessionKey = "agent:agent-b:device",
        text = "park me",
        thinkingLevel = "off",
        createdAtMs = 1,
        status = ChatOutboxStatus.Failed,
        retryCount = 0,
        lastError = "owner changed",
        ownerAgentId = "agent-a",
      )

    assertEquals(listOf(mismatched), outboxItemsForRecovery(listOf(mismatched)))
  }

  @Test
  fun liveToolDiffChangesTimelineContentVersion() {
    val pending = ChatPendingToolCall(toolCallId = "tool-1", name = "edit", startedAtMs = 1)
    val initial =
      prepareChatHistory(emptyList(), "agent:main:main", mainSessionKey = "agent:main:main").buildTimeline(
        pendingRunCount = 0,
        pendingToolCalls = listOf(pending),
        streamingAssistantText = null,
      )
    val updated =
      prepareChatHistory(emptyList(), "agent:main:main", mainSessionKey = "agent:main:main").buildTimeline(
        pendingRunCount = 0,
        pendingToolCalls = listOf(pending.copy(liveDiff = ChatDiffStat(added = 4, removed = 1))),
        streamingAssistantText = null,
      )

    assertEquals(initial.items.map(::chatTimelineItemKey), updated.items.map(::chatTimelineItemKey))
    assertTrue(initial.latestContentVersion != updated.latestContentVersion)
  }

  private fun textMessage(
    id: String,
    role: String,
    text: String,
  ): ChatMessage =
    ChatMessage(
      id = id,
      role = role,
      content = listOf(ChatMessageContent(type = "text", text = text)),
      timestampMs = null,
    )
}
