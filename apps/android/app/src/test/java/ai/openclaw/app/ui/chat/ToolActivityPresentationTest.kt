package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatAgentActivity
import ai.openclaw.app.chat.ChatToolActivity
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ToolActivityPresentationTest {
  private val json = Json { ignoreUnknownKeys = true }

  @Test
  fun `summaries preserve prepared visibility and exceptional outcomes`() {
    val quiet =
      ai.openclaw.app.chat
        .ChatAgentActivity("wait", "tool", "end", "Wait", status = "completed", hideFromChannelProgress = true)
    val failed =
      ai.openclaw.app.chat
        .ChatAgentActivity("failed", "tool", "end", "Check process", status = "failed")
    val unknown =
      ai.openclaw.app.chat
        .ChatAgentActivity("unknown", "tool", "end", "Outcome unknown")
    val skipped = ChatAgentActivity("skipped", "tool", "end", "Read draft", status = "skipped")
    val tools =
      listOf(
        tool("process").copy(activity = quiet, activityPrepared = true),
        tool("arbitrary_name").copy(activity = failed, activityPrepared = true),
        tool("read", isError = false).copy(activity = unknown, activityPrepared = true),
        tool("read").copy(activity = skipped, activityPrepared = true),
        tool("ToolSearch").copy(activity = failed.copy(itemId = "lookup", title = "Find tools"), activityPrepared = true),
        tool("write").copy(activity = skipped.copy(itemId = "blocked", title = "Save draft", status = "blocked"), activityPrepared = true),
      )
    assertEquals("Check process (failed), Outcome unknown, Read draft (skipped), Find tools (failed), Save draft (blocked)", summary(tools))
    assertEquals("Check process (failed)", summary(listOf(tools[1], tools[1])))
    assertEquals("", summary(listOf(tools.first())))
    assertEquals("", summary(listOf(tool("exec").copy(activityPrepared = true))))
    assertEquals("", summary(emptyList()))
  }

  @Test
  fun `loaded and cached summaries use web action wording`() {
    for ((status, expected) in listOf(
      null to "File reads, File changes, Commands, Searches, Page fetches",
      "completed" to "Read files, Changed files, Ran commands, Searched, Fetched pages",
      "running" to "Reading files, Changing files, Running commands, Searching, Fetching pages",
    )) {
      val tools =
        listOf("read", "mcp__openclaw__read", "edit", "write", "exec", "mcp_openclaw_exec", "web_search", "web_fetch").map { name ->
          tool(name).copy(activity = status?.let { ChatAgentActivity(name, "tool", if (it == "running") "start" else "end", name, status = it) }, activityPrepared = status != null)
        }
      assertEquals(expected, summary(tools))
    }
    val cached = tool("exec")
    val completed = cached.copy(activity = ChatAgentActivity("done", "tool", "end", "Exec", name = "exec", status = "completed"), activityPrepared = true, isError = true)
    val running = cached.copy(activity = ChatAgentActivity("running", "tool", "start", "Exec", status = "running"), activityPrepared = true)
    for (rawError in listOf(false, true)) {
      val unknown = cached.copy(isError = rawError, activity = ChatAgentActivity("unknown", "tool", "end", "Exec", summary = "Outcome unknown"), activityPrepared = true)
      assertEquals("Ran commands, Outcome unknown", summary(listOf(completed, unknown)))
      assertEquals("Outcome unknown", summary(listOf(unknown)))
      assertEquals(null, completedToolResultPresentation(unknown.copy(activity = unknown.activity?.copy(hideFromChannelProgress = true))).outcome)
    }
    assertEquals("Commands", summary(listOf(running)) { false })
    assertEquals("Ran commands", summary(listOf(cached, completed)))
    assertEquals("Running commands", summary(listOf(completed, running)))
    val unpaired = cached.copy(activity = ChatAgentActivity("unpaired", "tool", "end", "Exec", unpairedCall = true), activityPrepared = true)
    assertEquals("Commands", summary(listOf(unpaired)))
    assertEquals(null, completedToolResultPresentation(unpaired).outcome)
    val wrapper = tool("mcp__openclaw__dispatch_action")
    val resolved = wrapper.copy(activity = completed.activity, activityPrepared = true)
    val lookup = wrapper.copy(activity = ChatAgentActivity("lookup", "tool", "end", "Find tools", name = "ToolSearch", status = "completed"), activityPrepared = true)
    assertEquals("Ran commands", summary(listOf(resolved, lookup)))
    assertEquals("Find tools", summary(listOf(lookup)))
    assertEquals("", summary(listOf(lookup.copy(activity = lookup.activity?.copy(hideFromChannelProgress = true)))))
    for ((name, defaultTitle) in listOf("ToolSearch" to "ToolSearch", "tool_search" to "Tool Search")) {
      val restored = tool(name, result = "Available tool: read")
      val prepared = restored.copy(activity = ChatAgentActivity(name, "tool", "end", defaultTitle, name = name, status = "completed"), activityPrepared = true)
      assertEquals("Searches", summary(listOf(prepared)))
      assertEquals("Searches (failed)", summary(listOf(prepared.copy(activity = prepared.activity?.copy(status = "failed")))))
      assertEquals("Outcome unknown", summary(listOf(prepared.copy(activity = prepared.activity?.copy(status = null, summary = "Outcome unknown")))))
      assertEquals("Searches", summary(listOf(restored)))
      assertEquals("Commands", summary(listOf(restored, cached)))
      assertEquals("Commands", summary(listOf(cached, restored)))
    }
    assertEquals("", summary(listOf(wrapper)))
    val terminalActivity = json.decodeFromString(ChatAgentActivity.serializer(), """{"itemId":"tool:terminal-read","toolCallId":"terminal-read","name":"terminal","kind":"tool","phase":"end","title":"Terminal","status":"completed","meta":"action read, session id example-terminal","commandBearing":false}""")
    val terminal = tool("terminal", json.parseToJsonElement("""{"action":"read","sessionId":"example-terminal"}""") as JsonObject, result = "Retained terminal buffer.").copy(activity = terminalActivity, activityPrepared = true)
    assertEquals("Terminal", summary(listOf(terminal)))
    assertEquals("Retained terminal buffer.", completedToolResultPresentation(terminal).output)
    val bearing = tool("shell_command", buildJsonObject { put("command", "printf ready") }).copy(activity = terminalActivity.copy(title = "Shell Command", name = "shell_command", commandBearing = true), activityPrepared = true)
    assertEquals("Ran commands", summary(listOf(bearing)))
    assertEquals("Shell Command", summary(listOf(bearing.copy(activity = bearing.activity?.copy(commandBearing = false)))))
    assertEquals("Commands", summary(listOf(bearing.copy(activity = null, activityPrepared = false))))
    assertEquals("", summary(listOf(bearing.copy(activity = null, activityPrepared = false, arguments = buildJsonObject { put("command", 42) }))))
    val process = tool("process", result = "Useful output")
    assertEquals("", summary(listOf(process)))
    assertEquals("Commands", summary(listOf(cached, process)))
    assertEquals("Commands, Process (failed)", summary(listOf(cached, process.copy(isError = true))))
  }

  @Test
  fun `command row omits tool name and shell wrapper`() {
    val tool =
      tool(
        "bash",
        buildJsonObject { put("command", "/bin/zsh -lc 'node scripts/check.mjs'") },
      )

    assertEquals("node scripts/check.mjs", completedCommandText(tool))
    for (key in listOf("description", "path", "query")) {
      val described = tool.copy(arguments = null, detail = "$key: Check the saved report", result = null)
      assertEquals(null, completedCommandText(described))
      assertTrue(completedToolResultPresentation(described).expandable)
    }
  }

  @Test
  fun `expanded terminal retains multiline command while summary stays one line`() {
    val command = "pwd\nprintf done"
    val tool = tool("bash", buildJsonObject { put("command", command) })
    assertEquals("pwd", completedCommandText(tool))
    assertEquals(command, completedCommandText(tool, singleLine = false))
    val wrapped = tool.copy(arguments = buildJsonObject { put("command", "/bin/sh -lc '\n$command'") })
    assertEquals("pwd", completedCommandText(wrapped))
    assertEquals("\n$command", completedCommandText(wrapped, singleLine = false))
  }

  @Test
  fun `progress note uses web receipt wording`() {
    val note = tool("progress_card", buildJsonObject { put("markdown", "Still working") })
    assertEquals("Progress note updated", progressReceiptLabel(note))
    val wrapper = ChatTimelineTool("wrapper", tool("exec", result = "Only openable output").copy(activityPrepared = true))
    val receipt = ChatTimelineTool("receipt", note.copy(result = "Progress card updated"))
    val receiptGroup = ChatTimelineItem.ToolActivity("receipt", listOf(wrapper, receipt), settledToolKeys = setOf(wrapper.identity, receipt.identity))
    assertEquals(receiptGroup.tools, primaryToolActivityDetails(receiptGroup, toolActivityDetails(receiptGroup.tools)))
    val clear = note.copy(arguments = JsonObject(emptyMap()), result = "Progress card cleared")
    val provisional = clear.copy(result = null, activity = ChatAgentActivity("provisional", "tool", "end", "Progress Card", name = "progress_card", unpairedCall = true), activityPrepared = true)
    val provisionalGroup = ChatTimelineItem.ToolActivity("provisional", listOf(ChatTimelineTool("provisional", provisional)))
    assertEquals("", toolActivitySummary(provisionalGroup))
    assertFalse(hasToolActivityPresentation(provisionalGroup))
    assertTrue(toolActivityDetails(provisionalGroup.tools).isEmpty())
    assertEquals("Outcome unknown", summary(listOf(provisional.copy(activity = checkNotNull(provisional.activity).copy(unpairedCall = false, summary = "Outcome unknown")))))
    val kept =
      listOf(
        note,
        clear.copy(arguments = null),
        clear.copy(isError = true),
        clear.copy(activity = ChatAgentActivity("blocked", "tool", "end", "Progress Card", status = "blocked")),
        clear.copy(activity = ChatAgentActivity("skipped", "tool", "end", "Progress Card", status = "skipped")),
        clear.copy(activity = ChatAgentActivity("unknown", "tool", "end", "Progress Card", summary = "Outcome unknown")),
        tool("exec", result = "Exact command output"),
        tool("process", result = "Quiet but useful output").copy(activityPrepared = true),
      ).mapIndexed { index, call -> ChatTimelineTool("detail-$index", call) }
    assertEquals(kept, toolActivityDetails(listOf(ChatTimelineTool("clear", clear), ChatTimelineTool("prepared-clear", clear.copy(isError = true, activity = ChatAgentActivity("clear", "tool", "end", "Progress Card", status = "completed"), activityPrepared = true))) + kept))

    val command = tool("exec")
    val lookup = tool("ToolSearch").copy(activity = ChatAgentActivity("lookup", "tool", "end", "Find tools", status = "completed"), activityPrepared = true)
    assertEquals("", summary(listOf(note)))
    assertEquals("Commands", summary(listOf(command, note)))
    assertEquals("Find tools", summary(listOf(lookup, note)))
    assertEquals("Progress Card (failed)", summary(listOf(note.copy(isError = true))))
    for ((name, output) in listOf("update_plan" to "Plan updated", "mcp__openclaw__progress_card" to "Progress card cleared")) {
      val unavailable = tool(name, result = output)
      val group = ChatTimelineItem.ToolActivity("progress", listOf(ChatTimelineTool("progress", unavailable)))
      assertTrue(hasToolActivityPresentation(group))
      assertEquals(output, completedToolResultPresentation(unavailable).output)
      assertFalse(hasToolActivityPresentation(group.copy(tools = listOf(ChatTimelineTool("progress", unavailable.copy(arguments = JsonObject(emptyMap())))))))
    }
    val wrapped = note.copy(name = "mcp_openclaw_tool_call", activity = ChatAgentActivity("wrapped-progress", "tool", "end", "Progress Card", name = "progress_card", status = "completed"), activityPrepared = true)
    assertEquals("", summary(listOf(wrapped)))
    assertEquals("Commands", summary(listOf(command, wrapped)))
  }

  @Test
  fun `malformed projected strings do not crash command or progress rendering`() {
    val arguments =
      buildJsonObject {
        put("command", buildJsonArray {})
        put("markdown", buildJsonObject {})
      }
    assertEquals(null, completedCommandText(tool("bash", arguments)))
    assertEquals("Progress cleared", progressReceiptLabel(tool("progress_card", arguments)))
    for (key in listOf("command", "cmd")) {
      for (value in listOf(JsonPrimitive(42), JsonPrimitive(false))) {
        assertEquals(null, completedCommandText(tool("exec", JsonObject(mapOf(key to value)))))
      }
      for (value in listOf("42", "false")) {
        assertEquals(value, completedCommandText(tool("exec", buildJsonObject { put(key, value) })))
      }
    }
    assertEquals("42", completedCommandText(tool("exec").copy(detail = "command: 42")))
    assertEquals("false", completedCommandText(tool("exec").copy(detail = "cmd: false")))
  }

  @Test
  fun `progress plan uses web receipt wording`() {
    val plan =
      tool(
        "progress_card",
        buildJsonObject {
          put(
            "plan",
            buildJsonArray {
              add(
                buildJsonObject {
                  put("step", "Inspect")
                  put("status", "completed")
                },
              )
              add(
                buildJsonObject {
                  put("step", "Build APK")
                  put("status", "in_progress")
                },
              )
            },
          )
        },
      )

    assertEquals("Progress updated — 1/2 · Build APK", progressReceiptLabel(plan))
    val legacy = plan.copy(name = "update_plan", arguments = JsonObject(checkNotNull(plan.arguments) + ("explanation" to kotlinx.serialization.json.JsonPrimitive("Finishing the retained plan"))), result = "Plan updated")
    assertEquals("", summary(listOf(legacy)))
    assertEquals("Commands", summary(listOf(tool("exec"), legacy)))
    assertEquals("Update Plan (failed)", summary(listOf(legacy.copy(isError = true))))
    assertEquals("Outcome unknown", summary(listOf(legacy.copy(activity = ChatAgentActivity("legacy", "tool", "end", "Update Plan", summary = "Outcome unknown"), activityPrepared = true))))
  }

  @Test
  fun `error flag makes blank result expandable with web failure copy`() {
    val presentation = completedToolResultPresentation(tool("read", isError = true))

    assertEquals(true, presentation.expandable)
    assertEquals("Tool error", presentation.outputLabel)
    assertEquals("No output — tool failed.", presentation.output)
    assertEquals("Failed", presentation.outcome)
  }

  @Test
  fun `command errors preserve result and expose failure presentation`() {
    val presentation =
      completedToolResultPresentation(tool("exec", result = "permission denied", isError = true))

    assertEquals(true, presentation.expandable)
    assertEquals("Tool error", presentation.outputLabel)
    assertEquals("permission denied", presentation.output)
    assertEquals("Failed", presentation.outcome)
  }

  @Test
  fun `prepared outcomes override raw errors in result and progress presentation`() {
    val outcomes =
      listOf(
        Triple("skipped", "Skipped", false),
        Triple("blocked", "Blocked", false),
        Triple("failed", "Failed", true),
        Triple("completed", null, false),
        Triple("running", null, false),
        Triple(null, null, false),
      )
    for ((status, outcome, failed) in outcomes) {
      val call =
        tool("exec", result = "Result detail", isError = !failed).copy(
          activity = ChatAgentActivity("exec-id", "tool", "end", "Check draft", status = status),
          activityPrepared = true,
        )
      val presentation = completedToolResultPresentation(call)
      assertTrue(presentation.expandable)
      assertEquals(if (failed) "Tool error" else null, presentation.outputLabel)
      assertEquals("Result detail", presentation.output)
      assertEquals(outcome, presentation.outcome)
      val progress = call.copy(name = "progress_card", activity = checkNotNull(call.activity).copy(summary = if (status == null) "Outcome unknown" else null))
      assertEquals(if (failed) "Progress update failed" else outcome ?: "Progress update", progressReceiptLabel(progress))
      val expectedSummary =
        when (status) {
          "completed", "running" -> ""
          null -> "Outcome unknown"
          else -> "Check draft ($status)"
        }
      assertEquals(expectedSummary, summary(listOf(progress)))
    }
  }

  @Test
  fun `command without text or output remains nonexpandable and neutral`() {
    val presentation = completedToolResultPresentation(tool("exec"))

    assertEquals(false, presentation.expandable)
    assertEquals(null, presentation.outputLabel)
    assertEquals(null, presentation.output)
    assertEquals(null, presentation.outcome)
  }

  @Test
  fun `commands remain inspectable without output`() {
    val commands = listOf("mkdir -p reports\ncp report.txt reports/", "printf '%s' " + "long-argument".repeat(40))
    for (command in commands) {
      for (result in listOf(null, "", " \n\t")) {
        val call = tool("exec", arguments = buildJsonObject { put("command", command) }, result = result)
        val presentation = completedToolResultPresentation(call)
        assertEquals(true, presentation.expandable)
        assertEquals(command, completedCommandText(call, singleLine = false))
        assertEquals(null, presentation.output)
        assertEquals(null, presentation.outcome)
        val wrapper = ChatTimelineTool("wrapper", tool("exec", result = "Only retained output").copy(activityPrepared = true))
        val child = ChatTimelineTool("child", call.copy(detail = "command: $command", activity = ChatAgentActivity("child", "tool", "end", "Exec", status = "completed"), activityPrepared = true))
        val group = ChatTimelineItem.ToolActivity("output", listOf(wrapper, child), settledToolKeys = setOf(wrapper.identity, child.identity))
        assertEquals(group.tools, primaryToolActivityDetails(group, toolActivityDetails(group.tools)))
      }
    }
  }

  private fun summary(
    tools: List<ChatToolActivity>,
    isRunning: (ChatTimelineTool) -> Boolean = { it.activity.activity?.status == "running" },
  ): String = completedToolGroupSummary(tools.mapIndexed { index, tool -> ChatTimelineTool("tool-$index", tool) }, isRunning)

  private fun tool(
    name: String,
    arguments: kotlinx.serialization.json.JsonObject? = null,
    result: String? = null,
    isError: Boolean = false,
  ) = ChatToolActivity("$name-id", name, null, result, isError, arguments)
}
