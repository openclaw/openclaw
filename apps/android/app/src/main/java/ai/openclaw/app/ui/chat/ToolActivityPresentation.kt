package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatToolActivity
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.nonBlankString
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject

internal enum class CompletedToolKind { Command, Read, Edit, Write, Search, Fetch, Progress, Other }

internal fun completedToolKind(name: String): CompletedToolKind =
  when (name.trim().lowercase()) {
    "bash", "exec", "shell", "run_command", "run_terminal_cmd", "terminal", "exec_command" -> CompletedToolKind.Command
    "read", "read_file", "readfile", "notebookread", "notebook_read" -> CompletedToolKind.Read
    "edit", "edit_file", "multiedit", "multi_edit", "notebookedit", "notebook_edit", "apply_patch", "applypatch", "patch" -> CompletedToolKind.Edit
    "write", "write_file", "create_file" -> CompletedToolKind.Write
    "grep", "find", "glob", "ls", "list", "codebase_search" -> CompletedToolKind.Search
    "web_fetch", "webfetch", "fetch" -> CompletedToolKind.Fetch
    "progress_card" -> CompletedToolKind.Progress
    else -> CompletedToolKind.Other
  }

internal fun completedToolDisplayName(name: String): String =
  when (name.trim().lowercase()) {
    "progress_card" -> "Progress Card"
    "cua_repl", "cua_repl.js" -> "Cua Repl.js"
    else -> readableToolName(name)
  }

/** Tools the Gateway hides from progress stay out of every summary. */
internal val ChatToolActivity.isListed: Boolean
  get() = activity?.isVisible != false && completedToolKind(name) != CompletedToolKind.Progress

private fun ChatToolActivity.target(): String? = listOf("file_path", "path", "filePath", "notebook_path").firstNotNullOfOrNull { arguments.nonBlankString(it) }

/** One phrase for a stretch of work, such as "Read 2 files, ran 3 commands". Null when nothing can be counted. */
internal fun toolGroupSummary(tools: List<ChatToolActivity>): String? {
  val phrases =
    tools.filter { it.isListed }.groupBy { completedToolKind(it.name) }.map { (kind, group) ->
      val files = group.mapNotNull { it.target() }.toSet().size + group.count { it.target() == null }
      when (kind) {
        CompletedToolKind.Read -> if (files == 1) nativeString("Read 1 file") else nativeString("Read \$count files", files)
        CompletedToolKind.Edit -> if (files == 1) nativeString("Edited 1 file") else nativeString("Edited \$count files", files)
        CompletedToolKind.Write -> if (files == 1) nativeString("Wrote 1 file") else nativeString("Wrote \$count files", files)
        CompletedToolKind.Command -> if (group.size == 1) nativeString("Ran 1 command") else nativeString("Ran \$count commands", group.size)
        CompletedToolKind.Search -> if (group.size == 1) nativeString("Ran 1 search") else nativeString("Ran \$count searches", group.size)
        CompletedToolKind.Fetch -> if (group.size == 1) nativeString("Opened 1 page") else nativeString("Opened \$count pages", group.size)
        CompletedToolKind.Progress, CompletedToolKind.Other -> if (group.size == 1) nativeString("Used 1 tool") else nativeString("Used \$count tools", group.size)
      }
    }
  if (phrases.isEmpty()) return null
  return phrases.mapIndexed { index, phrase -> if (index == 0) phrase else phrase.replaceFirstChar { it.lowercase() } }.joinToString(", ")
}

/** A failure stays on the line only while no later reply has addressed it. */
internal fun unansweredFailureLabel(
  summary: String,
  item: ChatTimelineItem.ToolActivity,
): String {
  val failed = if (item.lastFailureMessageIndex < 0) 0 else item.tools.count { it.activity.hasFailedOutcome }
  return if (failed == 0) summary else nativeString("\$summary · \$count failed", summary, failed)
}

/** Names the step in progress, for example "Reading launch notes.md". */
internal fun runningToolLabel(tool: ChatToolActivity): String {
  val file = tool.target()?.substringAfterLast('/')
  val fallback = tool.activity?.title ?: completedToolDisplayName(tool.name)
  return when (completedToolKind(tool.name)) {
    CompletedToolKind.Read -> file?.let { nativeString("Reading \$name", it) } ?: fallback
    CompletedToolKind.Edit -> file?.let { nativeString("Editing \$name", it) } ?: fallback
    CompletedToolKind.Write -> file?.let { nativeString("Writing \$name", it) } ?: fallback
    CompletedToolKind.Command -> completedCommandText(tool)?.let { nativeString("Running \$command", it) } ?: fallback
    else -> fallback
  }
}

internal fun completedCommandText(
  tool: ChatToolActivity,
  singleLine: Boolean = true,
): String? {
  val raw =
    tool.arguments.nonBlankString("command")
      ?: tool.arguments.nonBlankString("cmd")
      ?: tool.detail?.substringAfter(": ", tool.detail)
  var command = raw?.trim()?.takeIf(String::isNotEmpty) ?: return null
  command = command.replace(Regex("^(?:/bin/)?(?:bash|zsh|sh)\\s+-lc\\s+"), "").trim()
  if (command.length >= 2 && command.first() == command.last() && command.first() in charArrayOf('\'', '"')) {
    command = command.substring(1, command.lastIndex)
  }
  return if (singleLine) {
    command
      .lineSequence()
      .firstOrNull()
      ?.trim()
      ?.takeIf(String::isNotEmpty)
  } else {
    command
  }
}

internal data class CompletedToolResultPresentation(
  val expandable: Boolean,
  val output: String?,
  val outputLabel: String?,
  val outcome: String?,
)

internal val ChatToolActivity.hasFailedOutcome: Boolean
  get() = if (activity != null || activityPrepared) activity?.status == "failed" else isError

internal fun completedToolResultPresentation(tool: ChatToolActivity): CompletedToolResultPresentation {
  val result = tool.result?.takeIf { it.isNotBlank() }
  val isError = tool.hasFailedOutcome
  val hasDetail =
    if (completedToolKind(tool.name) == CompletedToolKind.Command) {
      completedCommandText(tool, singleLine = false)?.isNotBlank() == true
    } else {
      tool.detail?.isNotBlank() == true
    }
  return CompletedToolResultPresentation(
    expandable = result != null || hasDetail || isError,
    output = result ?: if (isError) nativeString("No output — tool failed.") else null,
    outputLabel = if (isError) nativeString("Tool error") else null,
    outcome =
      when {
        tool.activity?.status == "skipped" -> nativeString("Skipped")
        tool.activity?.status == "blocked" -> nativeString("Blocked")
        isError -> nativeString("Failed")
        else -> null
      },
  )
}

internal fun progressReceiptLabel(tool: ChatToolActivity): String {
  if (tool.activity?.status == "skipped") return nativeString("Skipped")
  if (tool.activity?.status == "blocked") return nativeString("Blocked")
  if (tool.hasFailedOutcome) return nativeString("Progress update failed")
  val args = tool.arguments
  val steps = (args?.get("plan") as? JsonArray)?.mapNotNull { it as? JsonObject }.orEmpty()
  if (steps.isNotEmpty()) {
    val completed = steps.count { it.nonBlankString("status") == "completed" }
    val current =
      steps.firstOrNull { it.nonBlankString("status") == "in_progress" }
        ?: steps.firstOrNull { it.nonBlankString("status") == "pending" }
        ?: steps.lastOrNull { it.nonBlankString("status") == "completed" }
    return nativeString("Progress updated — \$completed/\$total · \$step", completed, steps.size, current?.nonBlankString("step").orEmpty()).trimEnd(' ', '·')
  }
  return if (!args.nonBlankString("markdown").isNullOrBlank()) nativeString("Progress note updated") else nativeString("Progress cleared")
}
