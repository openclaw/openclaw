package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatAgentActivity
import ai.openclaw.app.chat.ChatDiffStat
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.chat.ChatPendingToolCall
import ai.openclaw.app.chat.ChatToolActivity
import ai.openclaw.app.chat.LiveToolActivityBridge
import ai.openclaw.app.chat.parseChatMessageContent
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ChatUnifiedToolActivityTest {
  private val user = ChatMessage("user", "user", listOf(ChatMessageContent(text = "Check the project")), 0)
  private val first = ChatPendingToolCall("read", "read", startedAtMs = 1, liveDiff = ChatDiffStat(3, 1), runId = "run")
  private val second = ChatPendingToolCall("exec", "exec", startedAtMs = 2, runId = "run")

  private fun result(
    id: String,
    run: String = "run",
    output: String? = "output",
  ): ChatMessage = ChatMessage("result-$run-$id", "toolresult", listOf(ChatMessageContent(type = "toolResult", toolActivity = ChatToolActivity(id, id, null, output, false))), 3, runId = run)

  private fun timeline(
    messages: List<ChatMessage>,
    calls: List<ChatPendingToolCall>,
    runs: Int = 1,
  ): ChatTimeline = prepareChatHistory(messages, "agent:main:dashboard:tools", "agent:main:main").buildTimeline(runs, calls, null)

  @Test fun expandedDispatcherKeepsItsRowAcrossTheChildAndHistoryHandoffs() {
    val args = Json.parseToJsonElement("""{"id":"exec","args":{"command":"check draft"}}""").jsonObject
    val wrapper = second.copy(toolCallId = "dispatch", name = "dispatch_action", args = args, dispatcher = true)
    val child = second.copy(toolCallId = "command", parentToolCallId = "dispatch", result = "draft", isComplete = true)
    val other = wrapper.copy(runId = "parallel")

    fun group(
      calls: List<ChatPendingToolCall>,
      history: List<ChatMessage> = emptyList(),
    ) = timeline(listOf(user) + history, calls, runs = 2).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()

    val start = group(listOf(wrapper))
    val expanded = start.rowKey(start.tools.single())
    val handedOff = group(listOf(wrapper, child, other))
    val target = handedOff.tools.single { it.activity.toolCallId == "command" }
    assertEquals(expanded, handedOff.rowKey(target))
    assertEquals(child, handedOff.liveTools[target.identity])
    assertEquals(
      2,
      handedOff.tools
        .map(handedOff::rowKey)
        .toSet()
        .size,
    )

    fun saved(
      id: String,
      role: String,
      tool: ChatToolActivity,
    ) = ChatMessage(id, role, listOf(ChatMessageContent(type = "toolCall", toolActivity = tool)), 3, runId = "run")

    val dispatch = saved("outer", "assistant", ChatToolActivity("dispatch", "exec", null, null, false, dispatcher = true))
    val recorded = saved("inner", "custom", ChatToolActivity("command", "exec", null, "draft", false, parentToolCallId = "dispatch"))
    val history = group(emptyList(), listOf(dispatch, recorded))
    assertEquals(expanded, history.rowKey(history.tools.single()))
    val retained = wrapper.copy(originalScope = start.toolScope, isComplete = true)
    val page = timeline(listOf(recorded), listOf(retained), runs = 0).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    assertEquals("root", page.toolScope)
    assertEquals(chatTimelineItemKey(start), chatTimelineItemKey(page))
    assertEquals(expanded, page.rowKey(page.tools.single()))
    val followup = user.copy(id = "next", timestampMs = 4, runId = "next-run")
    val refreshed = timeline(listOf(recorded, followup), listOf(retained), runs = 0)
    assertEquals(listOf("run:command", "next"), displayOrder(refreshed))
    assertEquals(listOf(chatTimelineItemKey(start)), toolKeys(refreshed))
    val stillOpen = refreshed.items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    assertEquals(expanded, stillOpen.rowKey(stillOpen.tools.single()))
    val ordinary = group(listOf(wrapper.copy(name = "exec", dispatcher = false), child))
    assertEquals(
      2,
      ordinary.tools
        .map(ordinary::rowKey)
        .toSet()
        .size,
    )
  }

  @Test fun savedChildWithItsOwnCommandKeepsTheOpenRowWhenItsPromptLeavesHistory() {
    val prompt = user.copy(runId = "run")
    val followup = user.copy(id = "next", timestampMs = 4, runId = "next-run")
    val input = Json.parseToJsonElement("""{"id":"openclaw:core:exec","args":{"command":"check draft"}}""").jsonObject
    val wrapper = second.copy(toolCallId = "dispatch", name = "dispatch_action", args = input, dispatcher = true, originalScope = prompt.id)
    val args = Json.parseToJsonElement("""{"command":"check saved draft"}""").jsonObject
    val call = ChatToolActivity("child", "exec", null, null, false, arguments = args, parentToolCallId = "dispatch")
    val child =
      ChatMessage(
        "inner",
        "custom",
        listOf(
          ChatMessageContent(type = "toolCall", toolActivity = call),
          ChatMessageContent(type = "toolResult", toolActivity = call.copy(arguments = null, result = "saved output")),
        ),
        3,
        runId = "run",
      )
    val bridge = LiveToolActivityBridge()
    val live = bridge.update(prompt.id, listOf(wrapper), messages = listOf(prompt))
    val open = timeline(listOf(prompt), live).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    bridge.update(prompt.id, emptyList(), messages = listOf(prompt))
    for (messages in listOf(listOf(child), listOf(child, followup))) {
      val history = prepareChatHistory(messages, "main", "main")
      val retained = bridge.update(history.toolScope, emptyList(), messages = messages)
      val group =
        history
          .buildTimeline(0, retained, null)
          .items
          .filterIsInstance<ChatTimelineItem.ToolActivity>()
          .single()
      val row = group.tools.single()
      assertEquals(chatTimelineItemKey(open), chatTimelineItemKey(group))
      assertEquals(open.rowKey(open.tools.single()), group.rowKey(row))
      assertEquals("check saved draft", completedCommandText(row.activity))
      assertEquals("saved output", row.activity.result)
    }
    assertTrue(bridge.update("root", emptyList(), messages = listOf(child.copy(runId = "other"))).isEmpty())
  }

  @Test fun omittedChildInputKeepsOnlyItsOwnVisibleDispatcherCommand() {
    val input = Json.parseToJsonElement("""{"id":"openclaw:core:exec","args":{"command":"check draft"}}""").jsonObject
    val wrapper = second.copy(toolCallId = "dispatch", name = "dispatch_action", args = input, dispatcher = true)
    val other = wrapper.copy(runId = "parallel", args = Json.parseToJsonElement("""{"id":"exec","args":{"command":"check another"}}""").jsonObject)
    val child = ChatToolActivity("child", "exec", null, null, false, parentToolCallId = "dispatch")
    val history =
      ChatMessage(
        "inner",
        "custom",
        listOf(
          ChatMessageContent(type = "toolCall", toolActivity = child),
          ChatMessageContent(type = "toolResult", toolActivity = child.copy(result = "saved draft")),
        ),
        3,
        runId = "run",
      )

    fun row(live: List<ChatPendingToolCall>): ChatToolActivity {
      val frame = timeline(listOf(user, history), live, runs = 2)
      return frame.items
        .filterIsInstance<ChatTimelineItem.ToolActivity>()
        .flatMap { it.tools }
        .single { it.key == "run:child" }
        .activity
    }

    assertNull(completedCommandText(row(listOf(other))))
    val observed = row(listOf(other, wrapper))
    assertEquals("saved draft", observed.result)
    assertEquals("check draft", completedCommandText(observed))
  }

  @Test fun omittedChildInputKeepsTheRequestSeparateFromTheExecutedCommand() {
    val input = Json.parseToJsonElement("""{"command":"wc -l draft.txt"}""").jsonObject
    val executed = Json.parseToJsonElement("""{"command":"wc -l checked.txt"}""").jsonObject
    val child = ChatToolActivity("count", "exec", null, null, false, parentToolCallId = "outer")

    fun display(
      name: String,
      call: ChatToolActivity = child,
      sibling: Boolean = false,
    ): ChatToolActivity {
      val wrapper = ChatToolActivity("outer", name, null, null, false, arguments = input, dispatcher = true)
      val parent = ChatMessage("request", "assistant", listOf(ChatMessageContent(type = "toolCall", toolActivity = wrapper)), 1, runId = "run")
      val parts =
        buildList {
          add(ChatMessageContent(type = "toolCall", toolActivity = call))
          add(ChatMessageContent(type = "toolResult", toolActivity = child.copy(result = "saved count")))
          if (sibling) add(ChatMessageContent(type = "toolCall", toolActivity = child.copy(toolCallId = "other")))
        }
      val nested = ChatMessage("nested", "custom", parts, 2, runId = "run")
      val rows = timeline(listOf(user, parent, nested), emptyList()).items.filterIsInstance<ChatTimelineItem.ToolActivity>()
      return rows.flatMap { it.tools }.single { it.key == "run:count" }.activity
    }

    for (name in listOf("draft-report", "exec")) {
      val missing = display(name)
      assertEquals("Requested: wc -l draft.txt", completedToolResultPresentation(missing).commandSummary)
      assertNull(missing.arguments)
      assertEquals("saved count", missing.result)
      val recorded = display(name, child.copy(arguments = executed))
      assertNull(completedToolResultPresentation(recorded).commandSummary)
      assertEquals("wc -l checked.txt", completedCommandText(recorded))
      val ambiguous = display(name, sibling = true)
      assertNull(completedCommandText(ambiguous))
      assertNull(completedToolResultPresentation(ambiguous).commandSummary)
    }
  }

  @Test fun directInputStaysARequestWhenACommandIsRewrittenOrRefused() {
    val args = Json.parseToJsonElement("""{"command":"wc -l draft.txt"}""").jsonObject
    val call = second.copy(args = args)
    val finished = call.copy(isComplete = true, isError = true, result = "checked.txt: missing")
    val block = ChatToolActivity("exec", "exec", null, null, false, arguments = args)
    val invocation = ChatMessage("call", "assistant", listOf(ChatMessageContent(type = "toolCall", toolActivity = block)), 1, runId = "run")
    val saved = result("exec", output = "checked.txt: missing")

    fun checkRequest(
      history: List<ChatMessage>,
      live: List<ChatPendingToolCall>,
      output: String?,
    ) {
      val group = timeline(listOf(user) + history, live).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
      val display = completedToolResultPresentation(group.tools.single().activity)
      assertEquals(output, display.output)
      assertNull(display.shellCommand)
      assertEquals("Requested: wc -l draft.txt", display.commandCaption)
    }
    checkRequest(emptyList(), listOf(call), null)
    checkRequest(emptyList(), listOf(finished.copy(result = "Refused")), "Refused")
    checkRequest(listOf(saved), listOf(finished), "checked.txt: missing")
    checkRequest(listOf(invocation, saved), emptyList(), "checked.txt: missing")
  }

  @Test fun directInputUsesOnlyStringCommandFields() {
    for (field in listOf("command", "cmd")) {
      val args = Json.parseToJsonElement("""{"$field":42}""").jsonObject
      val block = checkNotNull(parseChatMessageContent(Json.parseToJsonElement("""{"type":"toolCall","name":"exec","id":"exec","arguments":$args}""")))
      val history = ChatMessage("call", "assistant", listOf(block), 1, runId = "run")
      val live = timeline(listOf(user), listOf(second.copy(args = args)))
      val saved = timeline(listOf(user, history), emptyList())
      for (frame in listOf(live, saved)) {
        val group = frame.items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
        val tool = group.tools.single().activity
        assertNull(completedCommandText(tool))
        assertNull(completedToolResultPresentation(tool).commandCaption)
      }
    }
  }

  @Test fun completedChildKeepsItsPendingDispatcherInTheDisclosureUntilSettlement() {
    val parent = second.copy(toolCallId = "dispatch", name = "dispatch_action", dispatcher = true)
    val child = second.copy(parentToolCallId = "dispatch", result = "Report ready", isComplete = true)

    fun group(
      call: ChatPendingToolCall,
      history: List<ChatMessage> = emptyList(),
    ): ChatTimelineItem.ToolActivity {
      val frame = timeline(listOf(user) + history, listOf(call, child))
      val group = frame.items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
      val row = group.tools.single()
      assertEquals("Report ready", row.activity.result)
      assertTrue(group.liveTools.getValue(row.identity).isComplete)
      return group
    }
    val pending = group(parent)
    assertEquals(parent, pending.liveTools[parent.presentationKey()])
    val finished = group(parent.copy(isComplete = true))
    assertFalse(finished.liveTools.values.any { !it.isComplete })
    assertEquals(pending.rowKey(pending.tools.single()), finished.rowKey(finished.tools.single()))
    val receipt = ChatToolActivity("dispatch", "exec", null, "Report ready", false, dispatcher = true)
    val saved = result("dispatch").copy(content = listOf(ChatMessageContent(type = "toolResult", toolActivity = receipt)))
    val reconciled = group(parent, listOf(saved))
    assertFalse(reconciled.liveTools.values.any { !it.isComplete })
  }

  @Test fun dispatcherReplayProvisionalInvocationCannotSettleTheLiveParent() {
    val parent = second.copy(toolCallId = "outer", name = "dispatch_action", dispatcher = true)
    val tool = ChatToolActivity("outer", "exec", null, null, false, dispatcher = true)
    val step = ChatToolActivity("step", "exec", null, "ready", false, parentToolCallId = "outer")
    val child = ChatMessage("child", "custom", listOf(ChatMessageContent(type = "toolResult", toolActivity = step)), 2, runId = "run")
    val item = ChatAgentActivity("tool:outer", "tool", "end", "Exec", "outer", unpairedCall = true)
    for (provisional in listOf(item, item.copy(phase = "start", status = "running", unpairedCall = false))) {
      val call = ChatMessage("call", "assistant", listOf(ChatMessageContent(type = "toolCall", toolActivity = tool)), 1, runId = "run", activity = listOf(provisional))
      val frame = timeline(listOf(user, call, child), listOf(parent))
      val group = frame.items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
      assertEquals(listOf("run:step"), group.tools.map { it.key })
      assertEquals(parent, group.liveTools[parent.presentationKey()])
    }
  }

  @Test fun dispatcherReplayExplicitlyClearedTextDoesNotRestoreALivePreview() {
    val marker = "[Nested tool output omitted: exceeds display limit]"
    val step = ChatToolActivity("exec", "exec", null, null, false, parentToolCallId = "outer")
    val call = ChatMessageContent(type = "toolCall", toolActivity = step)
    val result = ChatMessageContent(type = "toolResult", toolActivity = step.copy(result = marker, resultOmitted = true))
    val child = ChatMessage("inner", "custom", listOf(call, result), 2, runId = "run")
    val cleared = checkNotNull(parseChatMessageContent(Json.parseToJsonElement("""{"type":"toolResult","toolCallId":"outer","toolName":"dispatch_action","content":[]}""")))
    val saved = ChatMessage("saved", "toolresult", listOf(cleared), 3, runId = "run")
    val live = second.copy(isComplete = true, parentToolCallId = "outer", result = "temporary output")
    val frame = timeline(listOf(user, child, saved), listOf(live))
    val group = frame.items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    val row = group.tools.single()
    assertEquals(marker, row.activity.result)

    val parent = second.copy(toolCallId = "outer", isComplete = true, dispatcher = true, result = "dispatcher preview")

    fun preview(
      wrapper: ChatPendingToolCall,
      history: List<ChatMessage> = listOf(user, child),
      extra: List<ChatPendingToolCall> = emptyList(),
    ) = timeline(history, listOf(wrapper) + extra)
      .items
      .filterIsInstance<ChatTimelineItem.ToolActivity>()
      .flatMap { it.tools }
      .single { it.key == "run:exec" }
      .activity.result

    assertEquals("dispatcher preview", preview(parent))
    assertEquals("temporary output", preview(parent, extra = listOf(live)))
    assertEquals(marker, preview(parent, listOf(user, child, saved)))
    assertEquals(marker, preview(parent.copy(hideFromChannelProgress = true)))
    assertEquals(marker, preview(parent.copy(runId = "other")))
    assertEquals(marker, preview(parent, extra = listOf(live.copy(toolCallId = "sibling"))))
  }

  @Test fun linkedDispatcherRetainsItsOwnPreparedOutcomeBesideTheChild() {
    val wrapper = ChatToolActivity("dispatch", "exec", null, null, false, dispatcher = true)
    val child = ChatToolActivity("exec", "exec", null, "3 lines", false, parentToolCallId = "dispatch")
    val nested = ChatMessage("inner", "custom", listOf(ChatMessageContent(type = "toolCall", toolActivity = child)), 2, runId = "run")
    val end = ChatAgentActivity("tool:dispatch", "tool", "end", "Exec", toolCallId = "dispatch", name = "exec")
    val live = second.copy(toolCallId = "dispatch", dispatcher = true, isComplete = true, isError = true, result = "earlier error")

    fun rows(items: List<ChatAgentActivity>): List<ChatToolActivity> {
      val invocation = ChatMessage("call", "assistant", listOf(ChatMessageContent(type = "toolCall", toolActivity = wrapper)), 1, runId = "run", activity = items)
      val receipt = ChatMessageContent(type = "toolResult", toolActivity = wrapper.copy(result = "Could not save the report"))
      val outer = result("dispatch").copy(content = listOf(receipt), activity = items)
      val history = listOf(user, invocation, nested, outer)

      fun project(calls: List<ChatPendingToolCall>) = timeline(history, calls).items.filterIsInstance<ChatTimelineItem.ToolActivity>().flatMap { row -> row.tools.map { it.activity } }
      val saved = project(emptyList())
      assertEquals(saved, project(listOf(live)))
      assertEquals("3 lines", saved.single { it.toolCallId == "exec" }.result)
      return saved
    }
    assertEquals("exec", rows(emptyList()).single().toolCallId)
    for ((status, label) in listOf("failed" to "Failed", "blocked" to "Blocked", "skipped" to "Skipped")) {
      val retained = rows(listOf(end.copy(status = status)))
      assertEquals(2, retained.size)
      val display = completedToolResultPresentation(retained.single { it.toolCallId == "dispatch" })
      assertEquals(label, display.outcome)
      assertEquals("Could not save the report", display.output)
    }
  }

  @Test fun linkedDispatcherReconcilesSeparatelyPreparedHistoryPages() {
    val parent = ChatToolActivity("dispatch", "exec", null, "saved copy", false, dispatcher = true)
    val child = ChatToolActivity("step", "exec", null, "3 lines", false, parentToolCallId = "dispatch")
    val end = ChatAgentActivity("tool:dispatch", "tool", "end", "Exec", toolCallId = "dispatch", status = "completed")
    val inner = end.copy(itemId = "tool:step", toolCallId = "step")
    val entry = ChatMessageContent(type = "toolResult", toolActivity = child)
    val page = ChatMessage("inner", "custom", listOf(entry), 2, runId = "run", activity = listOf(inner))
    val receipt = result("dispatch").copy(content = listOf(ChatMessageContent(type = "toolResult", toolActivity = parent)), activity = listOf(end))

    fun ids(vararg messages: ChatMessage) =
      timeline(listOf(user) + messages, emptyList())
        .items
        .filterIsInstance<ChatTimelineItem.ToolActivity>()
        .flatMap { group -> group.tools.map { it.activity.toolCallId } }

    assertEquals(listOf("dispatch"), ids(receipt))
    assertEquals(listOf("step"), ids(page, receipt))
    assertTrue("dispatch" in ids(page.copy(activity = emptyList()), receipt))
    assertTrue("dispatch" in ids(page, receipt.copy(activity = listOf(end.copy(status = null)))))
  }

  @Test fun linkedDispatcherKeepsAnUnsettledFailureAcrossAFollowup() {
    val prompt = user.copy(runId = "run")
    val next = user.copy(id = "next", runId = "next-run")
    val failed = second.copy(toolCallId = "dispatch", dispatcher = true, isError = true, result = "Save failed", originalScope = "user", isComplete = true)
    val child = second.copy(parentToolCallId = "dispatch", result = "3 lines", isComplete = true)
    val recorded = ChatToolActivity("exec", "exec", null, "3 lines", false, parentToolCallId = "dispatch")
    val saved = ChatMessage("inner", "custom", listOf(ChatMessageContent(type = "toolCall", toolActivity = recorded)), 2, runId = "run")
    val bridge = LiveToolActivityBridge()
    val live = bridge.update("user", listOf(failed, child), messages = listOf(prompt))
    val history = listOf(prompt, saved, next)
    val retained = bridge.update("next", emptyList(), messages = history)
    for (frame in listOf(timeline(listOf(prompt), live), timeline(history, retained))) {
      val group = frame.items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
      assertEquals(
        2,
        group.tools
          .map(group::rowKey)
          .distinct()
          .size,
      )
      val outer = group.tools.single { it.key == "run:dispatch" }.activity
      assertTrue(outer.hasFailedOutcome)
      assertEquals("Save failed", outer.result)
      assertEquals(
        "3 lines",
        group.tools
          .single { it.key == "run:exec" }
          .activity.result,
      )
    }
  }

  @Test fun commandProvenanceSeparatesDescriptionFromShellInput() {
    val args = Json.parseToJsonElement("""{"description":"Count the draft"}""").jsonObject
    val invalid = second.copy(args = args, isComplete = true, isError = true, result = "Missing command")
    val groups = timeline(listOf(user), listOf(invalid)).items.filterIsInstance<ChatTimelineItem.ToolActivity>()
    val row =
      groups
        .single()
        .tools
        .single()
        .activity
    val display = completedToolResultPresentation(row)
    assertNull(display.shellCommand)
    assertEquals("Count the draft", display.commandSummary)
    assertEquals("Missing command", display.output)
  }

  @Test fun commandProvenanceKeepsLiveChildArgsOutOfOmittedHistory() {
    val request = Json.parseToJsonElement("""{"command":"wc -l draft.txt"}""").jsonObject
    val actual = Json.parseToJsonElement("""{"command":"wc -l checked.txt"}""").jsonObject
    val child = ChatToolActivity("exec", "exec", null, null, false, parentToolCallId = "dispatch")
    val start = second.copy(parentToolCallId = "dispatch", args = request, isComplete = true)

    fun row(input: JsonObject?): ChatToolActivity {
      val content =
        listOf(
          ChatMessageContent(type = "toolCall", toolActivity = child.copy(arguments = input)),
          ChatMessageContent(type = "toolResult", toolActivity = child.copy(result = "saved count")),
        )
      val saved = ChatMessage("inner", "custom", content, 3, runId = "run")
      val groups = timeline(listOf(user, saved), listOf(start)).items.filterIsInstance<ChatTimelineItem.ToolActivity>()
      return groups
        .single()
        .tools
        .single()
        .activity
    }

    val missing = row(null)
    assertNull(completedToolResultPresentation(missing).shellCommand)
    assertEquals("Requested: wc -l draft.txt", completedToolResultPresentation(missing).commandSummary)
    assertNull(missing.arguments)
    assertEquals("wc -l checked.txt", completedToolResultPresentation(row(actual)).shellCommand)
  }

  @Test fun commandProvenanceKeepsTheResolvedWorkerStartVisibleWithoutClaimingExecution() {
    val args = Json.parseToJsonElement("""{"id":"openclaw:core:exec","args":{"id":"draft-report","command":"wc -l draft.txt"}}""").jsonObject
    val wrapper = second.copy(name = "dispatch_action", dispatcher = true, args = args)
    for (call in listOf(wrapper, wrapper.copy(isComplete = true, result = "Unable to open draft"))) {
      val groups = timeline(listOf(user), listOf(call)).items.filterIsInstance<ChatTimelineItem.ToolActivity>()
      val row =
        groups
          .single()
          .tools
          .single()
          .activity
      assertEquals("exec", row.name)
      assertEquals("wc -l draft.txt", completedCommandText(row))
      assertNull(completedToolResultPresentation(row).shellCommand)
      assertEquals(call.result, row.result)
    }
  }

  @Test fun omittedChildUsesOnlyItsOwnSavedDispatcherPreview() {
    val omitted = "[Nested tool output omitted: exceeds display limit]"
    val target = ChatToolActivity("exec", "exec", null, null, false, parentToolCallId = "dispatch")
    val placeholder = target.copy(result = omitted, resultOmitted = true)
    val dispatcher = ChatToolActivity("dispatch", "dispatch_action", null, "saved preview", false, dispatcher = true)
    val completed = ChatAgentActivity("tool:exec", "tool", "end", "Exec", toolCallId = "exec", status = "completed")
    val failed = second.copy(isComplete = true, result = "live preview", activity = completed.copy(status = "failed"))

    fun receipt(
      resultBlock: ChatToolActivity,
      envelope: ChatToolActivity = dispatcher,
      live: List<ChatPendingToolCall> = emptyList(),
      status: String = "completed",
    ): ChatToolActivity {
      val child =
        ChatMessage(
          "inner",
          "custom",
          listOf(
            ChatMessageContent(type = "toolCall", toolActivity = target),
            ChatMessageContent(type = "toolResult", toolActivity = resultBlock),
          ),
          2,
          runId = "run",
          activity = listOf(completed.copy(status = status)),
        )
      val outer = result("dispatch").copy(content = listOf(ChatMessageContent(type = "toolResult", toolActivity = envelope)))
      val parallel = result("dispatch", "other").copy(content = listOf(ChatMessageContent(type = "toolResult", toolActivity = dispatcher.copy(result = "other output"))))
      val frame = timeline(listOf(user, child, outer, parallel), live, runs = 2)
      val group = frame.items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
      assertEquals(
        "other output",
        group.tools
          .single { it.key == "other:dispatch" }
          .activity.result,
      )
      return group.tools.single { it.key == "run:exec" }.activity
    }

    assertEquals("saved preview", receipt(placeholder).result)
    assertEquals(omitted, receipt(placeholder, dispatcher.copy(result = "Save failed", isError = true)).result)
    assertEquals(omitted, receipt(placeholder, dispatcher.copy(result = null)).result)
    assertEquals(omitted, receipt(placeholder, dispatcher.copy(name = "exec", dispatcher = false)).result)
    assertEquals("live preview", receipt(placeholder, dispatcher.copy(result = null), listOf(failed)).result)

    fun replay(content: String): String? {
      val block = Json.parseToJsonElement("""{"type":"toolResult","toolCallId":"dispatch","toolName":"dispatch_action","content":$content}""")
      val saved = checkNotNull(parseChatMessageContent(block)?.toolActivity)
      return receipt(placeholder, saved, listOf(failed)).result
    }
    assertEquals(omitted, replay("""[{"type":"text","text":""}]"""))
    assertEquals(omitted, replay("""[{"type":"output_text","text":"  "},{"type":"text","text":""}]"""))
    assertEquals("saved", replay("""[{"type":"text","text":""},{"type":"text","text":"saved"}]"""))
    assertEquals("live preview", replay("""[{"type":"image"}]"""))
    val handoff = receipt(placeholder, live = listOf(failed))
    assertEquals("saved preview", handoff.result)
    assertTrue(handoff.hasFailedOutcome)
    assertEquals("blocked", receipt(placeholder, live = listOf(failed), status = "blocked").activity?.status)
    for (text in listOf("stored child", omitted, null)) {
      val explicit = receipt(target.copy(result = text), live = listOf(failed))
      assertEquals(text, explicit.result)
      assertFalse(explicit.hasFailedOutcome)
    }
  }

  @Test fun dispatcherLiveRowsUnwrapWithoutRewritingPendingCallsOrKeys() {
    val args = Json.parseToJsonElement("""{"id":"web_search","args":{"query":"OpenClaw release notes October 2026"}}""").jsonObject
    val call = first.copy(name = "tool_call", args = args)
    val group = timeline(listOf(user), listOf(call)).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    val tool = group.tools.single().activity
    assertEquals("web_search", tool.name)
    assertEquals("Web Search", completedToolDisplayName(tool.name))
    assertEquals(args["args"], tool.arguments)
    assertEquals(call.toolCallId, tool.toolCallId)
    assertEquals(listOf("run:read"), group.tools.map { it.key })
    assertEquals(call, group.liveTools.values.single())
    assertEquals("tool_call", call.name)
    assertEquals(args, call.args)
  }

  @Test fun liveDispatcherArgumentsFillMissingHistoryArguments() {
    val args = Json.parseToJsonElement("""{"id":"client:client:exec","args":{"command":"printf ready"}}""").jsonObject
    val call = first.copy(name = "tool_call", args = args)
    val history = result("read").copy(content = listOf(ChatMessageContent(type = "toolResult", toolActivity = ChatToolActivity("read", "exec", null, "ready", false))))
    val group = timeline(listOf(user, history), listOf(call)).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    val tool = group.tools.single().activity
    assertEquals(args["args"], tool.arguments)
    assertEquals("printf ready", completedCommandText(tool))
    assertEquals("ready", tool.result)
    assertEquals(call.copy(isComplete = true), group.liveTools.values.single())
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
    assertEquals(
      "answer",
      original.items
        .filterIsInstance<ChatTimelineItem.WorkedSummary>()
        .single()
        .key,
    )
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
    assertEquals(listOf("user") + answers, displayOrder(collapsed))
    val summaries = collapsed.items.filterIsInstance<ChatTimelineItem.WorkedSummary>()
    assertEquals(answers, summaries.asReversed().map { it.key })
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

  @Test fun ownerlessInvocationDoesNotMixParallelCommandsAndResults() {
    val invocation = ChatMessage("call", "assistant", listOf(ChatMessageContent(type = "toolCall", toolActivity = ChatToolActivity("exec", "exec", null, null, false))), 1)

    fun exec(
      run: String,
      start: Long,
    ) = second.copy(
      runId = run,
      startedAtMs = start,
      args = Json.parseToJsonElement("""{"command":"printf $run"}""").jsonObject,
      result = run,
      isComplete = true,
    )
    val one = exec("one", 2)
    val two = exec("two", 3)
    val group = timeline(listOf(user, invocation), listOf(two, one), runs = 2).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()

    assertEquals(
      listOf(null to null, "printf one" to "one", "printf two" to "two"),
      group.tools.map { completedCommandText(it.activity) to it.activity.result },
    )
    assertEquals(listOf(null, one, two), group.tools.map { group.liveTools[it.identity] })
  }

  @Test fun ownerlessInvocationCannotClaimTheOnlyVisibleParallelResult() = assertParallelResult("other", retire = false)

  @Test fun legacyResultCannotClaimAnOwnerlessParallelCommand() = assertParallelResult(null, retire = false)

  @Test fun retiringAParallelRunDoesNotRevealAnOwnerForItsResult() = assertParallelResult("other", retire = true)

  @Test fun laterPromptDoesNotGiveAnOlderParallelCallAnOwner() = assertParallelResult("other", retire = false, laterPrompt = true)

  private fun assertParallelResult(
    run: String?,
    retire: Boolean,
    laterPrompt: Boolean = false,
  ) {
    val invocation = ChatToolActivity("exec", "exec", "command: printf one", null, false)
    val command = ChatMessage("call", "assistant", listOf(ChatMessageContent(type = "toolCall", toolActivity = invocation)), 1)
    val live = second.copy(runId = run, presentationId = "${run.orEmpty()}:exec", result = "two", isComplete = true, isError = true)
    val bridge = LiveToolActivityBridge()
    val messages = listOf(user.copy(runId = run), command)

    fun frame(
      runs: Int,
      calls: List<ChatPendingToolCall>,
      transcript: List<ChatMessage> = messages,
    ): ChatTimelineItem.ToolActivity {
      val history = prepareChatHistory(transcript, "main", "main")
      val tools = bridge.update(history.toolScope, calls, runs)
      return history
        .buildTimeline(runs, tools, null, parallelToolRuns = bridge.hadParallelRuns)
        .items
        .filterIsInstance<ChatTimelineItem.ToolActivity>()
        .single()
    }

    val parallel = frame(2, listOf(live))
    val group =
      when {
        laterPrompt -> frame(1, listOf(live), messages + user.copy(id = "next", timestampMs = 4, runId = "next-run"))
        retire -> frame(1, emptyList())
        else -> parallel
      }
    assertEquals(listOf("printf one" to null, null to "two"), group.tools.map { completedCommandText(it.activity) to it.activity.result })
    assertEquals(listOf(false, true), group.tools.map { it.activity.isError })
    assertEquals(listOf(null, live), group.tools.map { group.liveTools[it.identity] })
  }

  @Test fun terminalBeforeHistoryKeepsTheRowWithoutClaimingItIsRunning() {
    val bridge = LiveToolActivityBridge()
    val before = bridge.update("turn", listOf(first))
    val gap = bridge.update("turn", emptyList())
    assertFalse(before.single().isComplete)
    assertTrue(gap.single().isComplete)
    assertEquals(first.toolCallId, gap.single().toolCallId)
    assertTrue(bridge.update("next-turn", emptyList()).isEmpty())
  }

  @Test fun completedWorkDoesNotReappearAsALiveDuplicate() {
    val answer = ChatMessage("answer", "assistant", listOf(ChatMessageContent(text = "Done")), 4, runId = "run")
    val completed = first.copy(isComplete = true)
    for (live in listOf(completed, completed.copy(isError = true, result = "stale failure"))) {
      val rows = timeline(listOf(user, result("read"), answer), listOf(live), runs = 0).items
      assertEquals(1, rows.filterIsInstance<ChatTimelineItem.WorkedSummary>().size)
      assertTrue(rows.filterIsInstance<ChatTimelineItem.ToolActivity>().isEmpty())
    }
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

  @Test fun exactEmptyReceiptClearsTheLiveResultBeforeTheUnrelatedQuestion() {
    val next = user.copy(id = "next", runId = "next-run", timestampMs = 4)
    val args = Json.parseToJsonElement("""{"command":"check report"}""").jsonObject
    val observed = second.copy(originalScope = next.id, args = args, result = "stale", isError = true, isComplete = true)
    val empty = ChatMessageContent(type = "toolResult", toolActivity = ChatToolActivity("exec", "tool", null, null, false))

    fun page(run: String): ChatTimeline {
      val receipt = ChatMessage("receipt", "toolresult", listOf(empty), 3, runId = run)
      return timeline(listOf(receipt, next), listOf(observed), runs = 0)
    }

    fun command(frame: ChatTimeline) =
      frame.items
        .filterIsInstance<ChatTimelineItem.ToolActivity>()
        .single()
        .tools
        .single()
        .activity

    assertEquals("stale", command(page("another-run")).result)
    val matched = page("run")
    val tool = command(matched)
    assertEquals("check report", completedCommandText(tool))
    assertNull(tool.result)
    assertFalse(tool.hasFailedOutcome)
    assertEquals(listOf("run:exec", "next"), displayOrder(matched))
  }

  @Test fun resultAloneSettlesTheOriginalCallWithoutMovingTheNextRunsTools() {
    val next = user.copy(id = "next", runId = "next-run")
    val older = second.copy(originalScope = "root", result = "live", isComplete = true)
    val history = listOf(next, result("exec", output = "saved"), result("read", run = "next-run"))
    val frame = timeline(history, listOf(older), runs = 2)
    assertEquals(listOf("run:exec", "next", "next-run:read"), displayOrder(frame))
    val receipt = frame.items.filterIsInstance<ChatTimelineItem.ToolActivity>().single { it.toolScope == "root" }
    val tool = receipt.tools.single().activity
    assertEquals("saved", tool.result)
  }

  @Test fun followupKeepsTheLivePreviewUntilTheOmittedChildHasSavedOutput() {
    val prompt = user.copy(runId = "run")
    val next = user.copy(id = "next", runId = "next-run")
    val bridge = LiveToolActivityBridge()
    val live = second.copy(originalScope = "user", parentToolCallId = "dispatch", isComplete = true, result = "live preview")
    bridge.update("user", listOf(live), messages = listOf(prompt))
    val call = ChatToolActivity("exec", "exec", "command: check draft", null, false, parentToolCallId = "dispatch")
    val omitted = call.copy(result = "[Nested tool output omitted: exceeds display limit]", resultOmitted = true)
    val child =
      ChatMessage(
        "child",
        "custom",
        listOf(ChatMessageContent(type = "toolCall", toolActivity = call), ChatMessageContent(type = "toolResult", toolActivity = omitted)),
        3,
        runId = "run",
      )
    val parent = ChatToolActivity("dispatch", "dispatch_action", null, "saved preview", false, dispatcher = true)
    val receipt = result("dispatch").copy(content = listOf(ChatMessageContent(type = "toolResult", toolActivity = parent)))
    val retained = bridge.update("next", emptyList(), messages = listOf(prompt, child, next))

    fun output(messages: List<ChatMessage>): String? {
      val group = timeline(messages, retained).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
      return group.tools
        .single()
        .activity.result
    }

    assertEquals("live preview", output(listOf(prompt, child, next)))
    val missing = ChatAgentActivity("tool:dispatch", "tool", "end", "Exec", toolCallId = "dispatch", unpairedCall = true)
    assertEquals("live preview", output(listOf(prompt, child, receipt.copy(activity = listOf(missing)), next)))
    assertEquals("saved preview", output(listOf(prompt, child, receipt, next)))
    val later = user.copy(id = "later", runId = "later-run")
    assertTrue(bridge.update("later", emptyList(), messages = listOf(prompt, child, receipt, next, later)).isEmpty())
  }

  @Test fun savedOutputDoesNotReplaceTheOnlyCopyOfAnOlderCommand() {
    val bridge = LiveToolActivityBridge()
    val prompt = user.copy(runId = "run")
    val args = Json.parseToJsonElement("""{"command":"check build"}""").jsonObject
    val call = second.copy(args = args, originalScope = "user", result = "old", isError = true, isComplete = true)
    bridge.update("user", listOf(call), messages = listOf(prompt))
    bridge.update("user", emptyList(), messages = listOf(prompt))
    val history = listOf(prompt, result("exec", output = "recorded"), user.copy(id = "next", runId = "next-run"))
    val calls = bridge.update("next", emptyList(), messages = history)
    val group = timeline(history, calls).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    val tool = group.tools.single().activity
    assertEquals("check build", completedCommandText(tool))
    assertEquals("recorded", tool.result)
    assertFalse(tool.hasFailedOutcome)
    assertNull(calls.single().result)
  }

  @Test fun followupKeepsAnOwnerlessSavedReceiptMatchedOnlyForASingleRun() {
    val prompt = user.copy(runId = "run")
    val saved = result("exec", output = "saved").copy(runId = null)
    val history = listOf(prompt, saved)
    val next = history + user.copy(id = "next", runId = "next-run")
    val args = Json.parseToJsonElement("""{"command":"check report"}""").jsonObject
    val live = second.copy(args = args, result = "stale", isComplete = true, isError = true, originalScope = "user")
    for (runs in listOf(1, 2)) {
      val bridge = LiveToolActivityBridge()
      bridge.update("user", listOf(live), runs, history)
      val retired = bridge.update("user", emptyList(), messages = history)
      val earlier = prepareChatHistory(history, "main", "main").buildTimeline(0, retired, null, parallelToolRuns = bridge.hadParallelRuns)
      val retained = bridge.update("next", emptyList(), 1, next)
      val later = prepareChatHistory(next, "main", "main").buildTimeline(1, retained, null, parallelToolRuns = bridge.hadParallelRuns)
      for (frame in listOf(earlier, later)) {
        val group = frame.items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
        val tools = group.tools.map { it.activity }
        if (runs == 1) {
          assertEquals("saved", tools.single().result)
          assertEquals("check report", completedCommandText(tools.single()))
          assertFalse(tools.single().hasFailedOutcome)
        } else {
          assertEquals(listOf("saved", "stale"), tools.map { it.result })
        }
      }
    }
  }

  @Test fun ownerlessResultCanArriveAfterTheFollowupWithoutClaimingAParallelCall() {
    val prompt = user.copy(runId = "run")
    val next = user.copy(id = "next", runId = "next-run", timestampMs = 4)
    val saved = result("exec", output = "saved").copy(runId = null)
    val args = Json.parseToJsonElement("""{"command":"check report"}""").jsonObject
    val live = second.copy(args = args, result = "stale", isComplete = true, isError = true, originalScope = "user")
    for (runs in listOf(1, 2)) {
      val bridge = LiveToolActivityBridge()
      bridge.update("user", listOf(live), runs, listOf(prompt))
      bridge.update("user", emptyList(), messages = listOf(prompt))
      val retained = bridge.update("next", emptyList(), 1, listOf(prompt, next))
      val pending = timeline(listOf(prompt, next), retained).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
      assertEquals(
        "stale",
        pending.tools
          .single()
          .activity.result,
      )
      assertTrue(
        pending.tools
          .single()
          .activity.hasFailedOutcome,
      )
      val group = timeline(listOf(prompt, saved, next), retained).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
      assertEquals("user", group.toolScope)
      val tools = group.tools.map { it.activity }
      if (runs == 1) {
        assertEquals("saved", tools.single().result)
        assertEquals("check report", completedCommandText(tools.single()))
        assertFalse(tools.single().hasFailedOutcome)
      } else {
        assertEquals(listOf("saved", "stale"), tools.map { it.result })
      }
    }
  }

  @Test fun followupKeepsAnOutcomeUntilTheSavedResultProvidesOne() {
    val prompt = user.copy(runId = "run")
    val next = user.copy(id = "next", runId = "next-run")
    for (status in listOf("blocked", "failed")) {
      val item = ChatAgentActivity("tool:exec", "tool", "end", "Exec", toolCallId = "exec", status = status)
      val live = second.copy(activity = item, result = "old", isComplete = true, originalScope = "user")
      val bridge = LiveToolActivityBridge()
      bridge.update("user", listOf(live), messages = listOf(prompt))
      val saved = result("exec")
      val retained = bridge.update("next", emptyList(), messages = listOf(prompt, saved, next))

      fun receipt(message: ChatMessage): ChatToolActivity {
        val frame = timeline(listOf(prompt, message, next), retained)
        val group = frame.items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
        return group.tools.single().activity
      }

      assertEquals(status, receipt(saved).activity?.status)
      assertEquals("output", receipt(saved).result)
      assertEquals("completed", receipt(saved.copy(activity = listOf(item.copy(status = "completed")))).activity?.status)
    }
  }

  @Test fun latePreparedOutcomeControlsVisibilityOutsideFoldedCompletedWork() {
    val answer = ChatMessage("answer", "assistant", listOf(ChatMessageContent(text = "Done")), 4, runId = "run")
    for ((status, visible) in listOf("blocked" to true, "failed" to true, "skipped" to false, "completed" to false, null to false)) {
      val activity = ChatAgentActivity("tool:read", "tool", "end", "Read project", toolCallId = "read", status = status)
      val rows = timeline(listOf(user.copy(runId = "run"), result("read"), answer), listOf(first.copy(activity = activity, isError = true, isComplete = true)), runs = 0).items
      assertEquals(1, rows.filterIsInstance<ChatTimelineItem.WorkedSummary>().size)
      val tools = rows.filterIsInstance<ChatTimelineItem.ToolActivity>().flatMap { it.tools.map { it.activity } }
      assertEquals("status=$status", if (visible) 1 else 0, tools.size)
      if (visible) {
        assertEquals(status, tools.single().activity?.status)
        assertEquals("output", tools.single().result)
      }
    }
  }

  @Test fun savedOutcomeReplacesPreparedLiveStatusInTheOpenRow() = assertSavedOutcome(folded = false)

  @Test fun savedOutcomeKeepsRetiredLiveFailuresInsideWorked() = assertSavedOutcome(folded = true)

  private fun assertSavedOutcome(folded: Boolean) {
    val item = ChatAgentActivity("tool:exec", "tool", "end", "Exec", toolCallId = "exec")
    val answer = ChatMessage("answer", "assistant", listOf(ChatMessageContent(text = "Done")), 4, runId = "run")
    for ((previous, saved) in listOf("blocked" to "completed", "failed" to "skipped", "skipped" to "completed")) {
      val live = second.copy(activity = item.copy(status = previous), result = "old", isComplete = true, isError = true)
      for (output in listOf(null, "saved")) {
        val recorded = result("exec", output = output).copy(activity = listOf(item.copy(status = saved)))
        val history = listOf(user.copy(runId = "run"), recorded) + listOfNotNull(answer.takeIf { folded })
        val rows = timeline(history, listOf(live), runs = if (folded) 0 else 1).items
        val tools = rows.filterIsInstance<ChatTimelineItem.ToolActivity>().flatMap { it.tools }
        if (folded) {
          assertEquals(1, rows.filterIsInstance<ChatTimelineItem.WorkedSummary>().size)
          assertTrue(tools.isEmpty())
        } else {
          val tool = tools.single().activity
          assertEquals(saved, tool.activity?.status)
          assertEquals(output, tool.result)
          assertFalse(tool.hasFailedOutcome)
        }
      }
    }
  }

  @Test fun onlyTheSavedResultCanSupplyTheTerminalOutcome() {
    val item = ChatAgentActivity("tool:exec", "tool", "end", "Exec", toolCallId = "exec", status = "completed")
    val content = ChatMessageContent(type = "toolCall", toolActivity = ChatToolActivity("exec", "exec", null, null, false))
    val invocation = ChatMessage("call", "assistant", listOf(content), 1, runId = "run", activity = listOf(item))
    val history = listOf(user.copy(runId = "run"), invocation, result("exec"))
    val answer = ChatMessage("answer", "assistant", listOf(ChatMessageContent(text = "Done")), 4, runId = "run")
    for (status in listOf("failed", "blocked")) {
      val live = second.copy(activity = item.copy(status = status), isComplete = true, result = "old")
      for (messages in listOf(history, history + answer)) {
        val rows = timeline(messages, listOf(live), runs = 0).items.filterIsInstance<ChatTimelineItem.ToolActivity>()
        assertEquals(1, rows.size)
        val tool =
          rows
            .single()
            .tools
            .single()
            .activity
        assertEquals(status, tool.activity?.status)
        assertEquals("output", tool.result)
      }
    }
  }

  @Test fun savedRawDenialKeepsAnExplicitBlockOrSkipUntilHistoryClassifiesIt() {
    val denied = ChatToolActivity("exec", "exec", null, "Not executed", true)
    val saved = result("exec").copy(content = listOf(ChatMessageContent(type = "toolResult", toolActivity = denied)))
    for (status in listOf("blocked", "skipped")) {
      val item = ChatAgentActivity("tool:exec", "tool", "end", "Exec", toolCallId = "exec", status = status)
      val live = second.copy(activity = item, isComplete = true, isError = true)
      val group = timeline(listOf(user, saved), listOf(live)).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
      val receipt = completedToolResultPresentation(group.tools.single().activity)
      assertEquals("Not executed", receipt.output)
      assertEquals(status.replaceFirstChar { it.titlecase() }, receipt.outcome)
      assertNull(receipt.outputLabel)
    }
  }

  @Test fun savedFailureSettlesTheLiveRunningRowWithoutLosingItsErrorLabel() = assertSavedFailure(completed = false)

  @Test fun savedFailureReplacesALiveCompletionWithoutLosingItsErrorLabel() = assertSavedFailure(completed = true)

  private fun assertSavedFailure(completed: Boolean) {
    val running = ChatAgentActivity("tool:exec", "tool", "start", "Exec", toolCallId = "exec", status = "running")
    val live = second.copy(activity = if (completed) running.copy(phase = "end", status = "completed") else running, isComplete = completed)
    val failure = ChatToolActivity("exec", "exec", null, "Missing report", true)
    val saved = result("exec").copy(content = listOf(ChatMessageContent(type = "toolResult", toolActivity = failure)))
    val group = timeline(listOf(user, saved), listOf(live)).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    val entry = group.tools.single()
    val display = completedToolResultPresentation(entry.activity)
    assertTrue(group.liveTools.getValue(entry.identity).isComplete)
    assertEquals("Missing report", display.output)
    assertEquals("Failed", display.outcome)
    assertEquals("Tool error", display.outputLabel)
  }

  @Test fun provisionalHistoryCannotReplaceTheWorkersResolvedCommand() {
    val args = Json.parseToJsonElement("""{"command":"wc -l draft.txt"}""").jsonObject
    val provisional = ChatToolActivity("exec", "draft-report", null, null, false, arguments = args, dispatcher = true)
    val unpaired = ChatAgentActivity("tool:exec", "tool", "end", "Draft report", "exec", "draft-report", unpairedCall = true)
    val invocation = ChatMessage("call", "assistant", listOf(ChatMessageContent(type = "toolCall", toolActivity = provisional)), 1, runId = "run", activity = listOf(unpaired))
    for (status in listOf("failed", "completed")) {
      val outcome = ChatAgentActivity("tool:exec", "tool", "end", "Exec", "exec", "exec", status)
      val live = second.copy(dispatcher = true, args = args, activity = outcome, isComplete = true, result = "draft output")
      val items = timeline(listOf(user, invocation), listOf(live)).items
      val row =
        items
          .filterIsInstance<ChatTimelineItem.ToolActivity>()
          .single()
          .tools
          .single()
          .activity
      assertEquals("exec", row.name)
      assertEquals(outcome, row.activity)
      assertEquals("wc -l draft.txt", completedCommandText(row))
      assertEquals("draft output", row.result)
    }
  }

  @Test fun savedDispatcherResultKeepsTheResolvedCommand() {
    val args = Json.parseToJsonElement("""{"id":"exec","args":{"command":"check report"}}""").jsonObject
    val live = second.copy(name = "dispatch_action", args = args, result = "old", isComplete = true)
    val saved = ChatToolActivity("exec", "dispatch_action", null, "saved", false)
    val message = result("exec").copy(content = listOf(ChatMessageContent(type = "toolResult", toolActivity = saved)))
    val group = timeline(listOf(user, message), listOf(live)).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    val row = group.tools.single().activity
    assertEquals("exec", row.name)
    assertEquals("check report", completedCommandText(row))
    assertEquals("saved", row.result)
  }

  @Test fun unpairedPlaceholderCannotSettleALiveFailure() {
    val json = Json { ignoreUnknownKeys = true }
    val unpaired =
      json.decodeFromString(
        ChatAgentActivity.serializer(),
        """{"itemId":"tool:exec","kind":"tool","phase":"end","title":"Exec","toolCallId":"exec","unpairedCall":true}""",
      )
    val call = ChatMessageContent(type = "toolCall", toolActivity = ChatToolActivity("exec", "exec", null, null, false))
    val invocation = ChatMessage("call", "assistant", listOf(call), 1, runId = "run", activity = listOf(unpaired))
    val live = second.copy(isError = true, isComplete = true, result = "report missing")

    fun display(receipt: ChatMessage): ChatToolActivity {
      val frame = timeline(listOf(user, invocation, receipt), listOf(live))
      val group = frame.items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
      return group.tools.single().activity
    }

    val pending = display(result("exec", output = "placeholder").copy(activity = listOf(unpaired)))
    assertEquals("report missing", pending.result)
    assertTrue(pending.hasFailedOutcome)
    val saved = display(result("exec", output = "recorded"))
    assertEquals("recorded", saved.result)
    assertFalse(saved.hasFailedOutcome)
  }

  @Test fun emptyResultWithoutACallRetiresOnlyItsOwnLiveOutput() {
    val empty = ChatToolActivity("exec", "tool", null, null, false)
    val saved = result("exec").copy(content = listOf(ChatMessageContent(type = "toolResult", toolActivity = empty)))
    val live = second.copy(isError = true, result = "stale")
    val other = live.copy(runId = "other", result = "other output")
    val group = timeline(listOf(user, saved), listOf(live, other), runs = 2).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()
    val row = group.tools.single { it.key == "run:exec" }
    assertNull(row.activity.result)
    assertFalse(row.activity.hasFailedOutcome)
    assertTrue(group.liveTools.getValue(row.identity).isComplete)
    assertEquals(
      "other output",
      group.tools
        .single { it.key == "other:exec" }
        .activity.result,
    )
    val ambiguous = timeline(listOf(user, saved.copy(runId = null)), listOf(live, other), runs = 2)
    assertEquals(
      listOf("stale", "other output"),
      ambiguous.items
        .filterIsInstance<ChatTimelineItem.ToolActivity>()
        .single()
        .tools
        .map { it.activity.result },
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
    val summaries = timeline(history, emptyList(), runs = 0).items.filterIsInstance<ChatTimelineItem.WorkedSummary>()
    assertEquals(2, summaries.sumOf { it.outcomes[WorkedToolOutcome.Failed] ?: 0 })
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
      timeline(listOf(user, call("first"), commentary, call("second"), result("read")), listOf(first.copy(args = args, result = "live output")))
        .items
        .filterIsInstance<ChatTimelineItem.ToolActivity>()
        .single()

    assertEquals(listOf("run:read", "run:read"), group.tools.map { it.key })
    assertEquals(listOf(null, "output"), group.tools.map { it.activity.result })
    assertEquals(listOf(args, null), group.tools.map { it.activity.arguments })
    assertTrue(group.liveTools.getValue("run:read" to "read").isComplete)
  }

  @Test fun preparedCompletionDoesNotHideTheLiveFailure() = assertLiveFailureUntilResult(folded = false)

  @Test fun foldedWorkKeepsTheLiveFailureUntilAResultArrives() = assertLiveFailureUntilResult(folded = true)

  private fun assertLiveFailureUntilResult(folded: Boolean) {
    val status = ChatAgentActivity("tool:exec", "tool", "end", "Run command", toolCallId = "exec", status = "completed")
    val call = ChatMessageContent(type = "toolCall", toolActivity = ChatToolActivity("exec", "exec", null, null, false))
    val history = listOf(user.copy(runId = "run"), ChatMessage("call", "assistant", listOf(call), 1, runId = "run", activity = listOf(status)))
    val ending = if (folded) listOf(ChatMessage("answer", "assistant", listOf(ChatMessageContent(text = "Done")), 4, runId = "run")) else emptyList()
    val live = second.copy(isComplete = true, isError = true, result = "refused")

    fun projection(messages: List<ChatMessage>) =
      timeline(messages + ending, listOf(live), runs = if (folded) 0 else 1)
        .items
        .filterIsInstance<ChatTimelineItem.ToolActivity>()
        .flatMap { it.tools }
        .singleOrNull()
        ?.activity

    val shown = projection(history)
    assertEquals("refused", shown?.result)
    assertTrue(shown?.hasFailedOutcome == true)
    val saved = projection(history + result("exec", output = null))
    assertNull(saved?.result)
    assertFalse(saved?.hasFailedOutcome == true)
  }

  @Test fun terminalHistoryKeepsLiveOutputUntilAnEmptyResultArrives() {
    val status = ChatAgentActivity("tool:exec", "tool", "end", "Run command", toolCallId = "exec", status = "completed")
    val call = ChatMessageContent(type = "toolCall", toolActivity = ChatToolActivity("exec", "exec", null, null, false))
    val history = listOf(user, ChatMessage("call", "assistant", listOf(call), 1, runId = "run", activity = listOf(status)))

    fun projected(
      messages: List<ChatMessage>,
      live: ChatPendingToolCall,
    ) = timeline(messages, listOf(live)).items.filterIsInstance<ChatTimelineItem.ToolActivity>().single()

    val settled = projected(history, second).liveTools.values.single()
    assertTrue(settled.isComplete)
    val live = second.copy(result = "live output", isComplete = true)
    assertEquals(
      "live output",
      projected(history, live)
        .tools
        .single()
        .activity.result,
    )
    assertNull(
      projected(history + result("exec", output = null), live)
        .tools
        .single()
        .activity.result,
    )
  }

  @Test fun liveToolResultProjectsCommandAndErrorUntilDurableHistoryReplacesIt() {
    val args = Json.parseToJsonElement("""{"command":"openclaw workboard add"}""").jsonObject
    val failed =
      second.copy(
        args = args,
        isError = true,
        isComplete = true,
        result = "tool-guard: refused",
      )

    fun projected(messages: List<ChatMessage>) =
      timeline(messages, listOf(failed))
        .items
        .filterIsInstance<ChatTimelineItem.ToolActivity>()
        .single()
        .tools
        .single()
        .activity

    val liveTool = projected(listOf(user))
    assertEquals("openclaw workboard add", completedCommandText(liveTool))
    assertEquals("command: openclaw workboard add", liveTool.detail)
    assertTrue(liveTool.hasFailedOutcome)
    assertEquals("tool-guard: refused", completedToolResultPresentation(liveTool).output)

    for (output in listOf("durable output", null)) {
      val durableTool = projected(listOf(user, result("exec", output = output)))
      assertEquals(output, durableTool.result)
      assertFalse(durableTool.hasFailedOutcome)
      assertEquals("openclaw workboard add", completedCommandText(durableTool))
    }
  }
}
