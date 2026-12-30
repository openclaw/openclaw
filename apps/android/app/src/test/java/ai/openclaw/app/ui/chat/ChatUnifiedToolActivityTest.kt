package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatAgentActivity
import ai.openclaw.app.chat.ChatDiffStat
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.chat.ChatPendingToolCall
import ai.openclaw.app.chat.ChatToolActivity
import ai.openclaw.app.chat.parseChatMessageContent
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ChatUnifiedToolActivityTest {
  private val user = ChatMessage("user", "user", listOf(ChatMessageContent(text = "Check the project")), 0)
  private val first = ChatPendingToolCall("read", "read", startedAtMs = 1, liveDiff = ChatDiffStat(3, 1), runId = "run")
  private val second = ChatPendingToolCall("exec", "exec", startedAtMs = 2, runId = "run")

  private fun result(
    id: String,
    run: String = "run",
    output: String = "output",
  ): ChatMessage = ChatMessage("result-$run-$id", "toolresult", listOf(ChatMessageContent(type = "toolResult", toolActivity = ChatToolActivity(id, id, null, output, false))), 3, runId = run)

  private fun timeline(
    messages: List<ChatMessage>,
    calls: List<ChatPendingToolCall>,
    runs: Int = 1,
  ): ChatTimeline = prepareChatHistory(messages, "agent:main:dashboard:tools", "agent:main:main").buildTimeline(runs, calls, null)

  @Test fun dispatcherLiveRowsUnwrapWithoutRewritingPendingCallsOrKeys() {
    val args = Json.parseToJsonElement("""{"id":"web_search","args":{"query":"OpenClaw release notes October 2026"}}""").jsonObject
    for (dispatcher in listOf("tool_call", "mcp__openclaw__dispatch_action", "mcp_openclaw_tool_call")) {
      val call = first.copy(name = dispatcher, args = args)
      val group = timeline(listOf(user), listOf(call)).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
      val tool = group.tools.single().activity
      assertEquals("web_search", tool.name)
      assertEquals("Web Search", completedToolDisplayName(tool.name))
      assertEquals(args["args"], tool.arguments)
      assertEquals(call.toolCallId, tool.toolCallId)
      assertEquals(listOf("run:read"), group.tools.map { it.key })
      assertEquals(call, group.liveTools.values.single())
      assertEquals(dispatcher, call.name)
      assertEquals(args, call.args)
    }
  }

  @Test fun liveDispatcherArgumentsFillMissingHistoryArguments() {
    val args = Json.parseToJsonElement("""{"id":"client:client:exec","args":{"command":"printf ready","input":"1 + 1","scriptInputPresent":true}}""").jsonObject
    val call = first.copy(name = "tool_call", args = args)
    val history = result("read").copy(content = listOf(ChatMessageContent(type = "toolResult", toolActivity = ChatToolActivity("read", "exec", null, "ready", false))))
    val group = timeline(listOf(user, history), listOf(call)).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    val tool = group.tools.single().activity
    assertEquals(Json.parseToJsonElement("""{"command":"printf ready","input":"1 + 1"}"""), tool.arguments)
    assertEquals("printf ready", completedCommandText(tool))
    assertEquals("ready", tool.result)
    assertEquals(call.copy(isComplete = true), group.liveTools.values.single())

    for ((historyName, historyArguments, command) in listOf(
      Triple("mcp_openclaw_tool_call", null, "printf ready"),
      Triple("tool", null, "printf ready"),
      Triple("exec", JsonObject(emptyMap()), "printf ready"),
      Triple("mcp__openclaw__exec", JsonObject(emptyMap()), "printf ready"),
      Triple("exec", Json.parseToJsonElement("""{"command":"printf durable"}""").jsonObject, "printf durable"),
      Triple("exec", Json.parseToJsonElement("""{"scriptInputPresent":true}""").jsonObject, null),
    )) {
      val original = ChatToolActivity("read", historyName, null, "ready", false, historyArguments)
      val retained = history.copy(content = listOf(ChatMessageContent(type = "toolResult", toolActivity = original)))
      val projected = timeline(listOf(user, retained), listOf(call)).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
      val resolved = projected.tools.single().activity
      assertEquals(if (historyName == "mcp_openclaw_tool_call" || historyName == "tool") "exec" else historyName, resolved.name)
      assertEquals(CompletedToolKind.Command, completedToolKind(resolved.name))
      assertEquals(command, completedCommandText(resolved))
      assertEquals("ready", resolved.result)
      assertEquals(group.tools.single().identity, projected.tools.single().identity)
      assertEquals(original, retained.content.single().toolActivity)
    }
    for (name in listOf("progress_card", "mcp_openclaw_progress_card", "mcp__openclaw__progress_card", "update_plan")) {
      val clear = ChatToolActivity("read", if (name == "progress_card") "tool" else name, null, "Progress card cleared", false, JsonObject(emptyMap()))
      val retained = history.copy(content = listOf(ChatMessageContent(type = "toolResult", toolActivity = clear)))
      val note = call.copy(name = name, args = Json.parseToJsonElement("""{"markdown":"Earlier progress"}""").jsonObject)
      val projected = timeline(listOf(user, retained), listOf(note)).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
      assertEquals(
        clear.arguments,
        projected.tools
          .single()
          .activity.arguments,
      )
      assertTrue(toolActivityDetails(projected.tools).isEmpty())
      assertFalse(hasToolActivityPresentation(projected))
    }

    val raw = Json.parseToJsonElement("""{"id":"exec","args":{"command":42,"cmd":false,"scriptInputPresent":true}}""").jsonObject
    val invalid = call.copy(name = "mcp_openclaw_tool_call", args = raw)
    val rejected = history.copy(content = listOf(ChatMessageContent(type = "toolResult", toolActivity = ChatToolActivity("read", "exec", null, "Live failure output retained.", true))))
    val overlaid =
      timeline(listOf(user, rejected), listOf(invalid))
        .items
        .filterIsInstance<ChatTimelineItem.ToolActivity>()
        .single()
        .tools
        .single()
        .activity
    val invalidDisplay = Json.parseToJsonElement("""{"command":42,"cmd":false}""")
    assertEquals(invalidDisplay, overlaid.arguments)
    assertEquals(
      invalidDisplay,
      timeline(listOf(user), listOf(invalid))
        .items
        .filterIsInstance<ChatTimelineItem.ToolActivity>()
        .single()
        .tools
        .single()
        .activity.arguments,
    )
    assertEquals(null, completedCommandText(overlaid))
    assertEquals("Live failure output retained.", overlaid.result)
    assertTrue(overlaid.hasFailedOutcome)
    assertEquals(raw, invalid.args)
  }

  @Test fun liveDispatcherDiscardsNonObjectInnerArguments() {
    for (inner in listOf("", ",\"args\":null", ",\"args\":[]", ",\"args\":\"input\"", ",\"args\":3")) {
      val call = first.copy(name = "tool_call", args = Json.parseToJsonElement("""{"id":"web_search"$inner}""").jsonObject)
      val tool =
        timeline(listOf(user), listOf(call))
          .items
          .filterIsInstance<ChatTimelineItem.ToolActivity>()
          .single()
          .tools
          .map { it.activity }
          .single()
      assertEquals("web_search", tool.name)
      assertEquals(JsonObject(emptyMap()), tool.arguments)
    }
  }

  @Test fun liveAndPartialHistoryHaveOneStableDisclosureWithDurableOutputAndLiveDiff() {
    val live = timeline(listOf(user), listOf(first, second)).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    val partial = timeline(listOf(user, result("read")), listOf(second, first.copy(isComplete = true))).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    val complete = timeline(listOf(user, result("read"), result("exec")), emptyList()).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    assertEquals(chatTimelineItemKey(live), chatTimelineItemKey(partial))
    assertEquals(chatTimelineItemKey(live), chatTimelineItemKey(complete))
    assertEquals(listOf("read", "exec"), partial.tools.map { it.activity.toolCallId })
    assertEquals(listOf("read", "exec"), complete.tools.map { it.activity.toolCallId })
    assertEquals(
      "output",
      partial.tools
        .first()
        .activity.result,
    )
    assertEquals(ChatDiffStat(3, 1), partial.liveTools.getValue(partial.tools.first().identity).liveDiff)
    assertEquals(live.tools.map { it.key }, partial.tools.map { it.key })
    assertEquals(live.tools.map { it.key }, complete.tools.map { it.key })
  }

  private fun displayOrder(frame: ChatTimeline): List<String> =
    frame.items.asReversed().mapNotNull { item ->
      when (item) {
        is ChatTimelineItem.Message -> item.message.id
        is ChatTimelineItem.ToolActivity -> item.tools.map { it.key }.joinToString()
        else -> null
      }
    }

  private fun toolKeys(frame: ChatTimeline) = frame.items.filterIsInstance<ChatTimelineItem.ToolActivity>().map(::chatTimelineItemKey)

  @Test fun resumedToolFollowsASingleCompletedReply() {
    val answer = ChatMessage("answer", "assistant", listOf(ChatMessageContent(text = "Draft is ready")), 4, runId = "run")
    val history = listOf(user, result("read"), answer)
    for (owner in listOf("publish", null, "run")) {
      val run = owner ?: "publish"
      val calls = listOf(second.copy(runId = run, startedAtMs = 5))
      val live = timeline(history, calls)
      assertEquals(listOf("user", "run:read", "answer", "$run:exec"), displayOrder(live))
      val durable = timeline(history + result("exec", run, "published").copy(runId = owner, timestampMs = 6), calls)
      assertEquals(listOf("user", "run:read", "answer", "${owner.orEmpty()}:exec"), displayOrder(durable))
      assertEquals(toolKeys(live), toolKeys(durable))
      val latest = durable.items.filterIsInstance<ChatTimelineItem.ToolActivity>().first()
      assertEquals(
        "published",
        latest.tools
          .single()
          .activity.result,
      )
      assertTrue(
        latest.liveTools.values
          .single()
          .isComplete,
      )
    }
  }

  @Test fun overlappingResultsStayOnTheirSideOfAnExplicitAnswer() {
    val draft = ChatMessage("answer", "assistant", listOf(ChatMessageContent(text = "Draft is ready")), 4, runId = "run", phase = "final_answer")
    val history = listOf(user, result("read"), result("check", "publish"), draft)
    val live = timeline(history, listOf(second.copy(runId = "publish", startedAtMs = 5)))
    val finished = history + result("exec", "publish").copy(timestampMs = 6) + draft.copy(id = "done", runId = "publish", timestampMs = 7)
    val expanded = prepareChatHistory(finished, "main", "main").buildTimeline(0, emptyList(), null, expandedWorkKeys = setOf("answer", "done"))
    val expected = listOf("user", "run:read, publish:check", "answer", "publish:exec")
    assertEquals(expected, displayOrder(live))
    assertEquals(expected + "done", displayOrder(expanded))
    assertEquals(toolKeys(live), toolKeys(expanded))
  }

  @Test fun textOnlyReplyDoesNotTakeOverEarlierWork() {
    val answer = ChatMessage("answer", "assistant", listOf(ChatMessageContent(text = "Draft is ready")), 4, runId = "run", phase = "final_answer")
    val textOnly = answer.copy(id = "review", runId = "review", timestampMs = 5)
    val history = listOf(user, result("read"), answer, textOnly)
    val original = timeline(history, emptyList(), runs = 0)
    assertTrue(original.items.none { it is ChatTimelineItem.WorkedSummary })
    assertEquals("answer", prepareChatHistory(history, "main", "main").workSpans.single().key)
    assertEquals(listOf("user", "run:read", "answer", "review"), displayOrder(original))
    val live = timeline(history, listOf(second.copy(runId = "publish", startedAtMs = 6)))
    val finished = history + result("exec", "publish").copy(timestampMs = 7) + answer.copy(id = "done", runId = "publish", timestampMs = 8)
    val expanded = prepareChatHistory(finished, "main", "main").buildTimeline(0, emptyList(), null, expandedWorkKeys = setOf("answer", "done"))
    assertEquals(listOf("user", "run:read", "answer", "review", "publish:exec", "done"), displayOrder(expanded))
    assertEquals(toolKeys(live), toolKeys(expanded))
  }

  @Test fun unmatchedLiveToolFollowsCompletedRepliesAndKeepsItsIdentityInHistory() {
    val draft = first.copy(runId = "draft", isComplete = true)
    val verify = first.copy(runId = "verify", startedAtMs = 3, liveDiff = ChatDiffStat(4, 2), isComplete = true)
    val publish = second.copy(runId = "publish", startedAtMs = 5)
    val history =
      listOf(
        user,
        result("read", "draft", "draft notes").copy(timestampMs = 1),
        ChatMessage("draft-answer", "assistant", listOf(ChatMessageContent(text = "Draft is ready")), 2, runId = "draft"),
        result("read", "verify", "verified notes"),
        ChatMessage("verify-answer", "assistant", listOf(ChatMessageContent(text = "Notes verified")), 4, runId = "verify", phase = "final_answer"),
      )
    val calls = listOf(draft, verify, publish)
    val original = timeline(history.take(3), listOf(draft)).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    val live = timeline(history, calls)
    val withResult = history + result("exec", "publish", "notes published").copy(timestampMs = 6)
    val settled = timeline(withResult, calls)
    val expected = listOf("user", "draft:read", "draft-answer", "verify:read", "verify-answer", "publish:exec")
    assertEquals(expected, displayOrder(live))
    assertEquals(expected, displayOrder(settled))

    val liveGroups = live.items.filterIsInstance<ChatTimelineItem.ToolActivity>()
    val settledGroups = settled.items.filterIsInstance<ChatTimelineItem.ToolActivity>()
    assertEquals(listOf(publish, verify, draft), liveGroups.map { it.liveTools.values.single() })
    assertEquals(listOf(publish.copy(isComplete = true), verify, draft), settledGroups.map { it.liveTools.values.single() })
    assertEquals(chatTimelineItemKey(original), chatTimelineItemKey(liveGroups.last()))
    assertEquals(toolKeys(live), toolKeys(settled))
    assertEquals(
      listOf("notes published", "verified notes", "draft notes"),
      settledGroups.map {
        it.tools
          .single()
          .activity.result
      },
    )

    val reply = ChatMessage("publish-answer", "assistant", listOf(ChatMessageContent(text = "Notes published")), 7, runId = "publish")
    val completed = prepareChatHistory(withResult + reply, "main", "main")
    val answers = listOf("draft-answer", "verify-answer", "publish-answer")
    val collapsed = completed.buildTimeline(0, emptyList(), null)
    assertEquals(expected + "publish-answer", displayOrder(collapsed))
    assertTrue(collapsed.items.none { it is ChatTimelineItem.WorkedSummary })
    assertEquals(answers, completed.workSpans.map { it.key })
    val expanded = completed.buildTimeline(0, emptyList(), null, expandedWorkKeys = answers.toSet())
    assertEquals(expected + "publish-answer", displayOrder(expanded))
    assertEquals(toolKeys(live), toolKeys(expanded))
  }

  @Test fun commentaryDoesNotCreateASecondDisclosureOrLoseText() {
    val commentary = ChatMessage("commentary", "assistant", listOf(ChatMessageContent(text = "Now testing")), 2, phase = "commentary")
    val rows = timeline(listOf(user, result("read"), commentary, result("exec")), listOf(first, second)).items
    assertEquals(1, rows.filterIsInstance<ChatTimelineItem.ToolActivity>().size)
    assertTrue(rows.filterIsInstance<ChatTimelineItem.Message>().any { it.message == commentary })
  }

  @Test fun reusedCallIdsRemainDistinctAcrossRunsAndTurns() {
    val nextUser = user.copy(id = "next", timestampMs = 5)
    val rows = timeline(listOf(user, result("read"), nextUser, result("read", "next-run", "next-output")), listOf(first.copy(runId = "next-run"))).items.filterIsInstance<ChatTimelineItem.ToolActivity>()
    assertEquals(2, rows.size)
    assertEquals(
      listOf("next-output", "output"),
      rows.map {
        it.tools
          .single()
          .activity.result
      },
    )
    assertTrue(rows.last().liveTools.isEmpty())
    val sameTurn = timeline(listOf(user, result("read"), result("read", "parallel", "parallel-output")), listOf(first)).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    assertEquals(
      2,
      sameTurn.tools
        .map { it.key }
        .toSet()
        .size,
    )
    assertEquals(listOf("output", "parallel-output"), sameTurn.tools.map { it.activity.result })
  }

  @Test fun terminalBeforeHistoryKeepsTheRowWithoutClaimingItIsRunning() {
    val bridge = LiveToolActivityBridge()
    val command = second.copy(activity = ChatAgentActivity("tool:exec", "tool", "start", "Exec", toolCallId = "exec", name = "exec", status = "running"))
    val before = bridge.update("turn", listOf(command))
    val active = timeline(listOf(user), before).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    assertEquals("Running commands", completedToolGroupSummary(active.tools) { active.liveTools[it.identity]?.isComplete == false })
    val gap = bridge.update("turn", emptyList())
    val retired = timeline(listOf(user), gap).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    assertEquals("Commands", completedToolGroupSummary(retired.tools) { retired.liveTools[it.identity]?.isComplete == false })
    assertFalse(before.single().isComplete)
    assertTrue(gap.single().isComplete)
    assertEquals(command.toolCallId, gap.single().toolCallId)
    assertTrue(bridge.update("next-turn", emptyList()).isEmpty())
    val unpaired = ChatAgentActivity("tool:exec", "tool", "end", "Exec", toolCallId = "exec", name = "exec", unpairedCall = true)
    val pendingScript = ChatMessage("script-call", "assistant", listOf(ChatMessageContent(type = "toolCall", toolActivity = ChatToolActivity("exec", "exec", null, null, false))), 2, runId = "run", activity = listOf(unpaired))
    val explicit = command.copy(isComplete = true, activity = unpaired.copy(status = "completed", unpairedCall = false))
    val neutral = timeline(listOf(user, pendingScript), listOf(command.copy(isComplete = true, activity = null))).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    assertEquals("Commands", toolActivitySummary(neutral))
    val confirmed = timeline(listOf(user, pendingScript), listOf(explicit)).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    assertEquals("Ran commands", toolActivitySummary(confirmed))
    assertEquals(neutral.tools.single().identity, confirmed.tools.single().identity)
    assertEquals(listOf(unpaired), pendingScript.activity)
    val explicitUnknown = command.copy(isComplete = true, activity = unpaired.copy(unpairedCall = false, summary = "Outcome unknown"))
    val uncertain = timeline(listOf(user, pendingScript), listOf(explicitUnknown)).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    assertEquals("Explicit terminal uncertainty must replace provisional history", "Outcome unknown", toolActivitySummary(uncertain))
    assertEquals(confirmed.tools.single().identity, uncertain.tools.single().identity)
    assertEquals("Outcome unknown", completedToolResultPresentation(uncertain.tools.single().activity).outcome)
    val suppressedUnknown = explicitUnknown.copy(activity = checkNotNull(explicitUnknown.activity).copy(suppressChannelProgress = true))
    assertEquals("Commands", toolActivitySummary(timeline(listOf(user, pendingScript), listOf(suppressedUnknown)).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()))
    val hidden = pendingScript.copy(activity = listOf(unpaired.copy(hideFromChannelProgress = true)))
    assertEquals("", toolActivitySummary(timeline(listOf(user, hidden), listOf(explicitUnknown)).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()))
    assertEquals("", toolActivitySummary(timeline(listOf(user, hidden), listOf(explicit)).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()))
    val wrongRun = timeline(listOf(user, pendingScript), listOf(explicit.copy(runId = "other-run"))).items.filterIsInstance<ChatTimelineItem.ToolActivity>()
    assertEquals(
      null,
      wrongRun
        .flatMap { it.tools }
        .single { it.identity == neutral.tools.single().identity }
        .activity.activity
        ?.status,
    )
    val placeholder =
      result("exec", output = "aborted").copy(
        content =
          listOf(
            checkNotNull(
              parseChatMessageContent(
                Json.parseToJsonElement("""{"type":"toolResult","toolCallId":"exec","name":"exec","content":"aborted","isError":true,"details":{"openclawSyntheticMissingToolResult":true,"reason":"missing_tool_result"}}"""),
              ),
            ),
          ),
        activity = listOf(unpaired),
      )
    val provisional = timeline(listOf(user, pendingScript, placeholder), listOf(explicit)).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    assertTrue(provisional.tools.single().identity in provisional.settledToolKeys)
    assertEquals("Ran commands", toolActivitySummary(provisional))
    assertEquals(confirmed.tools.single().identity, provisional.tools.single().identity)
    assertEquals(
      null,
      provisional.tools
        .single()
        .activity.result,
    )
    assertEquals(
      "aborted",
      placeholder.content
        .single()
        .toolActivity
        ?.result,
    )
    assertTrue(
      provisional.tools
        .single()
        .activity.isError,
    )
    assertEquals(listOf(unpaired), placeholder.activity)
    val realUnprepared = result("exec", output = "aborted").copy(id = "streamed-exec-result")
    val streamed = timeline(listOf(user, pendingScript, placeholder, realUnprepared), listOf(explicit)).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    assertEquals(
      "A genuine result must not inherit synthetic provenance",
      "aborted",
      streamed.tools
        .single()
        .activity.result,
    )
    assertTrue(completedToolResultPresentation(streamed.tools.single().activity).expandable)
    assertEquals(confirmed.tools.single().identity, streamed.tools.single().identity)
    assertEquals(null, realUnprepared.activity)
    val success = result("exec", output = "aborted").copy(activity = listOf(unpaired.copy(status = "completed", unpairedCall = false)))
    val emptySuccess =
      success.copy(
        id = "empty-exec-result",
        content = listOf(checkNotNull(parseChatMessageContent(Json.parseToJsonElement("""{"type":"toolResult","toolCallId":"exec","name":"exec","content":[],"isError":false}""")))),
      )
    val emptied = timeline(listOf(user, pendingScript, placeholder, emptySuccess), emptyList()).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    assertEquals(
      "A received empty success must replace the synthetic result",
      null,
      emptied.tools
        .single()
        .activity.result,
    )
    assertFalse(
      emptied.tools
        .single()
        .activity.isSyntheticMissingResult,
    )
    assertFalse(completedToolResultPresentation(emptied.tools.single().activity).expandable)
    assertEquals("Ran commands", toolActivitySummary(emptied))
    assertEquals(
      "aborted",
      placeholder.content
        .single()
        .toolActivity
        ?.result,
    )
    val metadataOnly = pendingScript.copy(id = "exec-metadata", activity = success.activity)
    val definitive = timeline(listOf(user, pendingScript, success, metadataOnly), listOf(explicit)).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    assertEquals(
      success.activity?.single(),
      definitive.tools
        .single()
        .activity.activity,
    )
    assertEquals(
      "aborted",
      definitive.tools
        .single()
        .activity.result,
    )
    val definitiveUnknown = timeline(listOf(user, pendingScript, success), listOf(explicitUnknown)).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    assertEquals("Ran commands", toolActivitySummary(definitiveUnknown))
    assertEquals(
      "aborted",
      definitiveUnknown.tools
        .single()
        .activity.result,
    )
    val answered =
      prepareChatHistory(
        listOf(
          user,
          ChatMessage("explanation", "assistant", listOf(ChatMessageContent(text = "Checking the script")), 1, phase = "commentary", runId = "run"),
          pendingScript,
          success,
          ChatMessage("answer", "assistant", listOf(ChatMessageContent(text = "The check is finished")), 4, runId = "run"),
        ),
        "main",
        "main",
      )
    val covered = answered.buildTimeline(0, emptyList(), null)
    assertTrue(covered.items.any { it is ChatTimelineItem.WorkedSummary })
    assertTrue(covered.items.none { it is ChatTimelineItem.ToolActivity })
    assertEquals(covered.items, answered.buildTimeline(0, listOf(explicitUnknown), null).items)
    val durable = result("exec").copy(activity = listOf(unpaired.copy(status = "failed", unpairedCall = false)))
    val authoritative = timeline(listOf(user, pendingScript, durable), listOf(explicit)).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    assertEquals(
      "failed",
      authoritative.tools
        .single()
        .activity.activity
        ?.status,
    )
    assertEquals(
      "output",
      authoritative.tools
        .single()
        .activity.result,
    )
    val call = result("exec").copy(id = "history-call", role = "assistant", content = listOf(ChatMessageContent(type = "toolCall", toolActivity = ChatToolActivity("exec", "exec", null, null, false))), activity = listOf(checkNotNull(command.activity)))
    val pending = timeline(listOf(user, call), emptyList()).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    assertEquals("Running commands", toolActivitySummary(pending))
    val settled = timeline(listOf(user, call, result("exec")), emptyList()).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    assertEquals("Commands", toolActivitySummary(settled))
    val other = call.copy(id = "other-call", content = listOf(ChatMessageContent(type = "toolCall", toolActivity = ChatToolActivity("other", "exec", null, null, false))), activity = listOf(checkNotNull(command.activity).copy(itemId = "tool:other", toolCallId = "other")))
    val stillRunning = timeline(listOf(user, call, result("exec"), other), emptyList()).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    assertEquals("Running commands", toolActivitySummary(stillRunning))
  }

  @Test fun completedWorkDoesNotReappearAsALiveDuplicate() {
    val answer = ChatMessage("answer", "assistant", listOf(ChatMessageContent(text = "Done")), 4, runId = "run")
    val rows = timeline(listOf(user, result("read"), answer), listOf(first.copy(isComplete = true)), runs = 0).items
    assertTrue(rows.none { it is ChatTimelineItem.WorkedSummary })
    val direct = rows.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    assertEquals(
      "output",
      direct.tools
        .single()
        .activity.result,
    )
    assertTrue(
      direct.liveTools.values
        .single()
        .isComplete,
    )
    val receipt = result("read").copy(content = listOf(ChatMessageContent(type = "toolResult", toolActivity = ChatToolActivity("read", "progress_card", null, "Progress card cleared", false))), activity = emptyList())
    val prepared = prepareChatHistory(listOf(user.copy(runId = "run"), receipt, answer), "main", "main")
    val bridge = LiveToolActivityBridge()
    val clear = first.copy(name = "progress_card", args = JsonObject(emptyMap()), isComplete = true, activity = ChatAgentActivity("tool:read", "tool", "end", "Progress Card", toolCallId = "read", name = "progress_card", status = "completed", hideFromChannelProgress = true))
    bridge.update(prepared.toolScope, listOf(clear))
    val retained = bridge.update(prepared.toolScope, emptyList())
    for (expanded in listOf(emptySet(), setOf("answer"))) {
      val frame = prepared.buildTimeline(0, retained, null, expandedWorkKeys = expanded)
      assertTrue(frame.items.none { it is ChatTimelineItem.WorkedSummary })
      assertTrue(frame.items.filterIsInstance<ChatTimelineItem.ToolActivity>().none { hasToolActivityPresentation(it) })
    }
    assertEquals(
      null,
      prepared.rows
        .filterIsInstance<ChatTimelineItem.ToolActivity>()
        .single()
        .tools
        .single()
        .activity.arguments,
    )
  }

  @Test fun acknowledgementRekeyDoesNotRetainTheProvisionalRow() {
    val bridge = LiveToolActivityBridge()
    bridge.update("turn", listOf(first.copy(runId = "provisional", presentationId = "original-read")))
    val canonical = bridge.update("turn", listOf(first.copy(runId = "canonical", presentationId = "original-read")))
    assertEquals(listOf(first.copy(runId = "canonical", presentationId = "original-read")), canonical)
  }

  @Test fun laterResultArrivingFirstDoesNotReorderRunningRows() {
    val group = timeline(listOf(user, result("exec")), listOf(first, second.copy(isComplete = true))).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    assertEquals(listOf("read", "exec"), group.tools.map { it.activity.toolCallId })
    assertEquals(
      "output",
      group.tools
        .last()
        .activity.result,
    )
  }

  @Test fun olderLiveRunDoesNotMoveUnderANewerPrompt() {
    val firstUser = user.copy(runId = "run")
    val nextUser = user.copy(id = "next-user", runId = "next-run", timestampMs = 4)
    val rows = timeline(listOf(firstUser, result("read"), nextUser), listOf(first)).items.filterIsInstance<ChatTimelineItem.ToolActivity>()
    assertEquals(1, rows.size)
    assertEquals("user", rows.single().disclosureKey)
    assertEquals(
      "output",
      rows
        .single()
        .tools
        .map { it.activity }
        .single()
        .result,
    )
    assertEquals(
      first,
      rows
        .single()
        .liveTools.values
        .single()
        .copy(isComplete = false),
    )
  }

  @Test fun newerBlockedActivityIsVisibleEvenWhenHistoryPreparedAnEmptyActivityList() {
    val blocked = ChatAgentActivity("tool:read", "tool", "end", "Read project", toolCallId = "read", status = "blocked")
    val group = timeline(listOf(user, result("read").copy(activity = emptyList())), listOf(first.copy(activity = blocked, isComplete = true))).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    assertEquals(
      "blocked",
      group.tools
        .map { it.activity }
        .single()
        .activity
        ?.status,
    )
    assertEquals(
      "output",
      group.tools
        .single()
        .activity.result,
    )
    val read = ChatAgentActivity("tool:read", "tool", "end", "Read file", toolCallId = "read", status = "completed")
    val receipt = read.copy(itemId = "receipt", suppressChannelProgress = true)
    val firstRow = result("read", output = "First read detail").copy(id = "first-read-result", activity = listOf(read))
    val commentary = ChatMessage("commentary", "assistant", listOf(ChatMessageContent(text = "Checking the read again")), 4, phase = "commentary", runId = "run")
    for ((run, expected) in listOf("run" to "", "other-run" to "Read files")) {
      val rows = timeline(listOf(user, firstRow, commentary, result("read", run, "Second read detail").copy(id = "second-read-result", activity = emptyList())), emptyList()).items.filterIsInstance<ChatTimelineItem.ToolActivity>()
      assertEquals(expected, rows.map { toolActivitySummary(it) }.filter(String::isNotEmpty).joinToString(", "))
      assertEquals(listOf("First read detail", "Second read detail"), rows.flatMap { it.tools.map { entry -> entry.activity.result } })
    }
    for ((activity, expected) in listOf(read.copy(status = null, title = "Outcome unknown") to "Outcome unknown", read.copy(status = "skipped", title = "Read draft") to "Read draft (skipped)")) {
      for (laterActivity in listOf(emptyList(), listOf(receipt))) {
        val rows = timeline(listOf(user, firstRow.copy(activity = listOf(activity)), commentary, result("read", output = "Second read detail").copy(id = "second-read-result", activity = laterActivity)), emptyList()).items.filterIsInstance<ChatTimelineItem.ToolActivity>()
        assertEquals("Absent activity must not erase the earlier explicit warning", expected, rows.map { toolActivitySummary(it) }.filter(String::isNotEmpty).joinToString(", "))
        assertEquals(listOf("First read detail", "Second read detail"), rows.flatMap { it.tools.map { entry -> entry.activity.result } })
      }
    }
  }

  @Test fun identicalCallIdsAndTimestampsFromDifferentRunsAreNotTreatedAsAliases() {
    val bridge = LiveToolActivityBridge()
    val parallel = first.copy(runId = "parallel", presentationId = "parallel:read")
    val original = first.copy(presentationId = "run:read")
    bridge.update("turn", listOf(original, parallel))
    val retired = bridge.update("turn", listOf(parallel))
    assertEquals(2, retired.size)
    assertTrue(retired.single { it.runId == "run" }.isComplete)
    assertFalse(retired.single { it.runId == "parallel" }.isComplete)
  }

  @Test fun delayedResultDoesNotTransferAnOlderRunToTheNewestPrompt() {
    val call = result("read").copy(id = "call", role = "assistant", content = listOf(ChatMessageContent(type = "toolCall", toolActivity = ChatToolActivity("read", "read", "README.md", null, false))))
    val next = user.copy(id = "next-user", runId = "next-run", timestampMs = 4)
    val rows = timeline(listOf(user.copy(runId = "run"), call, next, result("read")), listOf(first)).items.filterIsInstance<ChatTimelineItem.ToolActivity>()
    assertEquals(1, rows.size)
    assertEquals("user", rows.single().disclosureKey)
    assertEquals(listOf("output"), rows.single().tools.map { it.activity.result })
  }

  @Test fun latePreparedOutcomeControlsVisibilityOutsideFoldedCompletedWork() {
    val answer = ChatMessage("answer", "assistant", listOf(ChatMessageContent(text = "Done")), 4, runId = "run")
    val commentary = ChatMessage("folded-commentary", "assistant", listOf(ChatMessageContent(text = "Checking the result")), 2, runId = "run", phase = "commentary")
    for ((status, visible) in listOf("blocked" to true, "failed" to true, "skipped" to false, "completed" to false, null to false)) {
      val activity = ChatAgentActivity("tool:read", "tool", "end", "Read project", toolCallId = "read", status = status)
      val rows = timeline(listOf(user.copy(runId = "run"), commentary, result("read"), answer), listOf(first.copy(activity = activity, isError = true, isComplete = true)), runs = 0).items
      assertEquals(1, rows.filterIsInstance<ChatTimelineItem.WorkedSummary>().size)
      val tools = rows.filterIsInstance<ChatTimelineItem.ToolActivity>().flatMap { it.tools.map { it.activity } }
      assertEquals("status=$status", if (visible) 1 else 0, tools.size)
      if (visible) {
        assertEquals(status, tools.single().activity?.status)
        assertEquals("output", tools.single().result)
      }
    }
    val blocked = ChatAgentActivity("tool:read", "tool", "end", "Read project", toolCallId = "read", status = "blocked")
    val quiet = result("read").copy(content = listOf(ChatMessageContent(type = "toolResult", toolActivity = ChatToolActivity("read", "progress_card", null, "Progress card cleared", false, JsonObject(emptyMap())))), activity = emptyList())
    val prepared = prepareChatHistory(listOf(user.copy(runId = "run"), quiet, answer), "agent:main:dashboard:tools", "agent:main:main")
    assertTrue(prepared.buildTimeline(0, emptyList(), null).items.none { it is ChatTimelineItem.WorkedSummary })
    val promoted =
      prepared
        .buildTimeline(0, listOf(first.copy(name = "progress_card", activity = blocked, isComplete = true)), null)
        .items
        .filterIsInstance<ChatTimelineItem.ToolActivity>()
        .single()
    assertEquals(
      "blocked",
      promoted.tools
        .single()
        .activity.activity
        ?.status,
    )
    assertEquals(
      "Progress card cleared",
      promoted.tools
        .single()
        .activity.result,
    )
    val unknownReceipt = quiet.copy(activity = null, content = listOf(ChatMessageContent(type = "toolResult", toolActivity = ChatToolActivity("read", "progress_card", null, "Retained receipt", false))))
    val owned = prepareChatHistory(listOf(user.copy(runId = "run"), commentary, unknownReceipt, answer), "main", "main")
    val candidateOnly = first.copy(name = "progress_card", args = JsonObject(emptyMap()), isComplete = true, presentationId = "candidate-only", activity = ChatAgentActivity("tool:read", "tool", "end", "Progress Card", toolCallId = "read", name = "progress_card", status = "completed", hideFromChannelProgress = true))
    val alertArgs = Json.parseToJsonElement("""{"markdown":"Retained alert context"}""").jsonObject
    val alert = candidateOnly.copy(args = alertArgs, presentationId = "promoted-alert", startedAtMs = 2, activity = blocked)
    val alerts = owned.buildTimeline(0, listOf(candidateOnly, alert), null).items.filterIsInstance<ChatTimelineItem.ToolActivity>()
    assertEquals(
      alertArgs,
      alerts
        .single()
        .tools
        .single()
        .activity.arguments,
    )
    assertEquals(
      "Retained receipt",
      alerts
        .single()
        .tools
        .single()
        .activity.result,
    )
  }

  @Test fun distinctCallIdentitiesKeepTheirRowsWhenDisplayKeysMatch() {
    val calls =
      ChatMessage(
        "calls",
        "assistant",
        listOf(
          ChatMessageContent(type = "toolCall", toolActivity = ChatToolActivity("c", "read", null, null, false)),
          ChatMessageContent(type = "toolCall", toolActivity = ChatToolActivity("b:c", "exec", null, null, false)),
        ),
        1,
      )
    val group =
      timeline(
        listOf(user, calls, result("c", run = "a:b"), result("b:c", run = "a")),
        listOf(first.copy(toolCallId = "c", runId = "a:b"), second.copy(toolCallId = "b:c", runId = "a", liveDiff = ChatDiffStat(8, 2))),
      ).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()

    assertEquals(listOf("c", "b:c"), group.tools.map { it.activity.toolCallId })
    assertEquals(listOf("a:b:c", "a:b:c"), group.tools.map { it.key })
    assertEquals(2, group.liveTools.size)
    assertEquals(listOf(ChatDiffStat(3, 1), ChatDiffStat(8, 2)), group.tools.map { group.liveTools.getValue(it.identity).liveDiff })
  }

  @Test fun matchingDisplayKeysSettleOnlyTheirOwnInvocation() {
    fun invocation(
      id: String,
      run: String,
    ) = ChatMessage("call-$id", "assistant", listOf(ChatMessageContent(type = "toolCall", toolActivity = ChatToolActivity(id, "exec", null, null, false))), 1, runId = run)
    val read = first.copy(toolCallId = "c", runId = "a:b")
    val exec = second.copy(toolCallId = "b:c", runId = "a")
    val group = timeline(listOf(user, invocation("c", "a:b"), invocation("b:c", "a"), result("c", "a:b")), listOf(read, exec)).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    assertEquals(listOf("a:b:c", "a:b:c"), group.tools.map { it.key })
    assertEquals(listOf(true, false), group.tools.map { group.liveTools.getValue(it.identity).isComplete })
  }

  @Test fun matchingDisplayKeysKeepDistinctCompletedOutcomes() {
    val calls = listOf("c" to "a:b", "b:c" to "a")
    val history =
      listOf(user) +
        calls.map { (id, run) ->
          result(id, run).copy(content = listOf(ChatMessageContent(type = "toolResult", toolActivity = ChatToolActivity(id, "exec", null, "failed", true))))
        } +
        calls.map { (_, run) ->
          ChatMessage("answer-$run", "assistant", listOf(ChatMessageContent(text = "Handled failure")), 4, runId = run, phase = "final_answer")
        }
    val prepared = prepareChatHistory(history, "main", "main")
    val frame = prepared.buildTimeline(0, emptyList(), null)
    assertTrue(frame.items.none { it is ChatTimelineItem.WorkedSummary })
    assertEquals(2, prepared.workSpans.sumOf { it.outcomes[WorkedToolOutcome.Failed] ?: 0 })
    val tools = frame.items.filterIsInstance<ChatTimelineItem.ToolActivity>().flatMap { it.tools }
    assertEquals(2, tools.map { it.identity }.distinct().size)
    assertTrue(tools.all { it.activity.hasFailedOutcome && it.activity.result == "failed" })
  }

  @Test fun bridgeKeepsDistinctCallsWithMatchingPresentationIds() {
    val bridge = LiveToolActivityBridge()
    val read = first.copy(toolCallId = "c", runId = "a:b", presentationId = "a:b:c")
    val exec = second.copy(toolCallId = "b:c", runId = "a", presentationId = "a:b:c")
    assertEquals(listOf(read, exec), bridge.update("turn", listOf(read, exec)))
    val retired = bridge.update("turn", listOf(exec))
    assertTrue(retired.single { it.toolCallId == "c" }.isComplete)
    assertFalse(retired.single { it.toolCallId == "b:c" }.isComplete)
  }

  @Test fun duplicateRowsShareSettlementButOnlyTheFirstReceivesLiveDetails() {
    fun call(id: String) =
      ChatMessage(
        id,
        "assistant",
        listOf(ChatMessageContent(type = "toolCall", toolActivity = ChatToolActivity("read", "read", null, null, false))),
        1,
        runId = "run",
      )
    val commentary = ChatMessage("commentary", "assistant", listOf(ChatMessageContent(text = "Checking again")), 2, runId = "run", phase = "commentary")
    val args = Json.parseToJsonElement("""{"path":"README.md"}""").jsonObject
    val group =
      timeline(listOf(user, call("first"), commentary, call("second"), result("read")), listOf(first.copy(args = args)))
        .items
        .filterIsInstance<ChatTimelineItem.ToolActivity>()
        .single()

    assertEquals(listOf("run:read", "run:read"), group.tools.map { it.key })
    assertEquals(listOf(null, "output"), group.tools.map { it.activity.result })
    assertEquals(listOf(args, null), group.tools.map { it.activity.arguments })
    assertTrue(group.liveTools.getValue("run:read" to "read").isComplete)
    val completed = ChatAgentActivity("tool:read", "tool", "end", "Read", toolCallId = "read", name = "read", status = "completed")
    val firstRow = call("prepared-first").copy(activity = listOf(completed))
    val secondRow = call("prepared-second").copy(activity = emptyList())
    val answer = ChatMessage("prepared-answer", "assistant", listOf(ChatMessageContent(text = "Done")), 4, runId = "run", phase = "final_answer")
    val prepared = prepareChatHistory(listOf(user, firstRow, commentary, secondRow, answer), "main", "main")
    val frame = prepared.buildTimeline(0, listOf(first.copy(args = JsonObject(emptyMap()), activity = completed, isComplete = true)), null, expandedWorkKeys = setOf("prepared-answer"))
    val coalesced = frame.items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    assertEquals(listOf(JsonObject(emptyMap()), null), coalesced.tools.map { it.activity.arguments })
    assertEquals(listOf(completed, null), coalesced.tools.map { it.activity.activity })
    assertFalse(hasToolActivityPresentation(coalesced))
    assertEquals(1, frame.items.filterIsInstance<ChatTimelineItem.WorkedSummary>().size)
    assertTrue(frame.items.any { it is ChatTimelineItem.Message && it.message == commentary })
  }
}
