package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatAgentActivity
import ai.openclaw.app.chat.ChatPendingToolCall
import ai.openclaw.app.chat.ChatToolActivity
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Test

class ToolActivityPresentationTest {
  private val labels =
    mapOf(
      "readChangesSummary" to "Read and changed files",
      "commandsRunning" to "Running commands",
      "commandsSummary" to "Ran commands",
      "commandsPending" to "Commands",
      "readsPending" to "File reads",
      "searchesSummary" to "Searched",
      "otherSummary" to "Used tools",
      "otherPending" to "Tool calls",
    )

  @Test
  fun `headlines combine file work and omit completed discovery and raw titles`() {
    val calls = listOf(tool("read"), tool("write"), tool("exec"), tool("exec", isError = true).copy(toolCallId = "failed"), tool("browser"), tool("ToolSearch"), tool("grep"))
    val entries = calls.mapIndexed { index, call -> ChatTimelineTool("call-$index", call, recordedResultFailed = call.isError) }
    val group = ChatTimelineItem.ToolActivity("group", entries)
    assertEquals("Read and changed files, ran commands", completedToolGroupSummary(group, labels))
    val browser = entries.single { it.activity.name == "browser" }
    assertEquals("Used tools", completedToolGroupSummary(group.copy(tools = listOf(browser)), labels))
    val skipped =
      browser.copy(
        activity = browser.activity.copy(activity = ChatAgentActivity("browser-id", "tool", "end", "Browser", status = "skipped"), activityPrepared = true, isError = true),
        recordedResultFailed = true,
      )
    assertEquals("Tool calls", completedToolGroupSummary(group.copy(tools = listOf(skipped)), labels))
    val poll = ChatTimelineTool("poll", tool("process", result = "No new output").copy(activityPrepared = true), recordedResultFailed = false)
    assertEquals("", completedToolGroupSummary(group.copy(tools = listOf(poll)), labels))
  }

  @Test
  fun `headline follows live settlement and approval without inventing success`() {
    val entry = ChatTimelineTool("call", tool("exec"))
    val live = ChatPendingToolCall(checkNotNull(entry.activity.toolCallId), "exec", startedAtMs = 1)
    val group = ChatTimelineItem.ToolActivity("group", listOf(entry), liveTools = mapOf(entry.identity to live))
    assertEquals("Running commands", completedToolGroupSummary(group, labels))
    assertEquals("Commands", completedToolGroupSummary(group, labels, waitingForApproval = true))
    assertEquals("Commands", completedToolGroupSummary(group.copy(liveTools = mapOf(entry.identity to live.copy(isComplete = true))), labels))
    assertEquals("Ran commands", completedToolGroupSummary(group.copy(tools = listOf(entry.copy(recordedResultFailed = false))), labels))
    val blocked = entry.copy(activity = entry.activity.copy(activity = ChatAgentActivity("approval", "tool", "end", "Exec", status = "blocked"), activityPrepared = true), recordedResultFailed = false)
    assertEquals("Commands", completedToolGroupSummary(group.copy(tools = listOf(blocked)), labels))
  }

  @Test
  fun `successful search remains visible when the file read failed`() {
    val group =
      ChatTimelineItem.ToolActivity(
        "group",
        listOf(
          ChatTimelineTool("search", tool("web_search", result = "Found notes"), recordedResultFailed = false),
          ChatTimelineTool("read", tool("read", result = "File not found", isError = true), recordedResultFailed = true),
        ),
      )
    assertEquals("File reads, searched", completedToolGroupSummary(group, labels))
  }

  @Test
  fun `a running step names its file or command`() {
    assertEquals("Reading a.md", runningToolLabel(tool("read", buildJsonObject { put("path", "notes/a.md") })))
    assertEquals("Running npm test", runningToolLabel(tool("bash", buildJsonObject { put("command", "npm test") })))
  }

  @Test
  fun `command row omits tool name and shell wrapper`() {
    val tool =
      tool(
        "bash",
        buildJsonObject { put("command", "/bin/zsh -lc 'node scripts/check.mjs'") },
      )

    assertEquals("node scripts/check.mjs", completedCommandText(tool))
  }

  @Test
  fun `expanded terminal retains multiline command while summary stays one line`() {
    val command = "pwd\nprintf done"
    val tool = tool("bash", buildJsonObject { put("command", command) })
    assertEquals("pwd", completedCommandText(tool))
    assertEquals(command, completedCommandText(tool, singleLine = false))
  }

  @Test
  fun `progress note uses web receipt wording`() {
    val note = tool("progress_card", buildJsonObject { put("markdown", "Still working") })
    assertEquals("Progress note updated", progressReceiptLabel(note))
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
  }

  @Test
  fun `a step states only the outcome and duration the Gateway reported`() {
    fun status(
      tool: ChatToolActivity,
      settled: Boolean = true,
    ) = ChatActivityStep.Tool("step", tool, running = false, settled = settled).status()
    val command = tool("exec", buildJsonObject { put("command", "npm test") })
    assertEquals("Done · 4s", status(command.copy(durationMs = 4_000)))
    assertEquals("Exit 1 · 3s", status(command.copy(isError = true, exitCode = 1, durationMs = 3_000)))
    assertEquals("Failed", status(command.copy(isError = true)))
    assertEquals(null, status(command, settled = false))
    listOf("skipped" to "Skipped", "blocked" to "Blocked", "failed" to "Failed", "completed" to "Done", null to null).forEach { (reported, shown) ->
      val prepared = command.copy(isError = true, activityPrepared = true, activity = ChatAgentActivity("exec-id", "tool", "end", "Check draft", status = reported))
      assertEquals(shown, status(prepared))
    }
  }

  private fun tool(
    name: String,
    arguments: kotlinx.serialization.json.JsonObject? = null,
    result: String? = null,
    isError: Boolean = false,
  ) = ChatToolActivity("$name-id", name, null, result, isError, arguments)
}
