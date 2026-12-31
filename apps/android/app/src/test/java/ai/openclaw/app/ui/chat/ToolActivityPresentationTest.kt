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
        Triple(null, null, false),
      )
    for ((status, outcome, failed) in outcomes) {
      for (rawError in listOf(false, true)) {
        for (result in listOf(null, "Result detail")) {
          val call =
            tool("exec", result = result, isError = rawError).copy(
              activity = ChatAgentActivity("exec-id", "tool", "end", "Check draft", status = status),
              activityPrepared = true,
            )
          val presentation = completedToolResultPresentation(call)
          assertEquals(result != null || failed, presentation.expandable)
          assertEquals(if (failed) "Tool error" else null, presentation.outputLabel)
          assertEquals(result ?: if (failed) "No output — tool failed." else null, presentation.output)
          assertEquals(outcome, presentation.outcome)
          val receipt = if (failed) "Progress update failed" else outcome ?: "Progress cleared"
          assertEquals(receipt, progressReceiptLabel(call.copy(name = "progress_card")))
        }
      }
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
      }
    }
  }

  private fun tool(
    name: String,
    arguments: kotlinx.serialization.json.JsonObject? = null,
    result: String? = null,
    isError: Boolean = false,
  ) = ChatToolActivity("$name-id", name, null, result, isError, arguments)
}
