package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatAgentActivity
import ai.openclaw.app.chat.ChatToolActivity
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Test

class ToolActivityPresentationTest {
  @Test
  fun `a stretch of work reads as one phrase and skips hidden tools`() {
    fun read(path: String) = tool("read", buildJsonObject { put("path", path) })
    val hidden = tool("process").copy(activity = ChatAgentActivity("wait", "tool", "end", "Wait", status = "completed", hideFromChannelProgress = true), activityPrepared = true)
    val command = tool("bash", buildJsonObject { put("command", "npm test") })
    assertEquals("Read 2 files, ran 3 commands", toolGroupSummary(listOf(read("a.md"), read("a.md"), hidden, read("b.md"), command, command, command)))
    assertEquals("Ran 1 command, used 1 tool", toolGroupSummary(listOf(command, tool("arbitrary_name"))))
    assertEquals(null, toolGroupSummary(listOf(hidden)))
    assertEquals("Reading a.md", runningToolLabel(read("notes/a.md")))
    assertEquals("Running npm test", runningToolLabel(command))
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
