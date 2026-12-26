package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatToolActivity
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.nonBlankString
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject

internal enum class CompletedToolKind { Command, Read, Edit, Write, Search, Fetch, Progress, Other }

private fun normalizedToolName(name: String): String =
  name
    .trim()
    .lowercase()
    .removePrefix("mcp__openclaw__")
    .removePrefix("mcp_openclaw_")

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

internal fun completedToolGroupSummary(tools: List<ChatToolActivity>): String {
  val visible = tools.filter { tool -> tool.activity?.isVisible ?: !tool.activityPrepared }
  val items =
    visible
      .filterNot { tool ->
        val name = normalizedToolName(tool.name)
        (name == "toolsearch" || name == "tool_search") &&
          (tool.activity?.status == "completed" || (tool.activity == null && !tool.isError))
      }.ifEmpty { visible }
  val (counted, named) =
    items.partition { tool ->
      when (completedToolKind(normalizedToolName(tool.name))) {
        CompletedToolKind.Other, CompletedToolKind.Progress -> false
        else -> tool.activity?.let { it.status == "completed" || it.status == "running" } ?: !tool.isError
      }
    }
  val counts =
    counted
      .groupingBy { completedToolKind(normalizedToolName(it.name)).let { kind -> if (kind == CompletedToolKind.Write) CompletedToolKind.Edit else kind } }
      .eachCount()
      .mapNotNull { (kind, count) ->
        when (kind) {
          CompletedToolKind.Command -> if (count == 1) nativeString("1 command") else nativeString("\$count commands", count)
          CompletedToolKind.Read -> if (count == 1) nativeString("1 file read") else nativeString("\$count file reads", count)
          CompletedToolKind.Edit, CompletedToolKind.Write -> if (count == 1) nativeString("1 file change") else nativeString("\$count file changes", count)
          CompletedToolKind.Search -> if (count == 1) nativeString("1 search") else nativeString("\$count searches", count)
          CompletedToolKind.Fetch -> if (count == 1) nativeString("1 page fetch") else nativeString("\$count page fetches", count)
          CompletedToolKind.Progress, CompletedToolKind.Other -> null
        }
      }
  val titles =
    named
      .groupingBy { tool ->
        val title = tool.activity?.title ?: completedToolDisplayName(tool.name)
        val status = tool.activity?.status
        when {
          status == "failed" || status == "blocked" || status == "skipped" -> nativeString("\$title (\$status)", title, status)
          tool.activity == null && tool.isError -> nativeString("\$title (failed)", title)
          else -> title
        }
      }.eachCount()
      .map { (title, count) -> if (count == 1) title else nativeString("\$title ×\$count", title, count) }
  return (counts + titles).joinToString(", ")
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
