package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatToolActivity
import ai.openclaw.app.chat.toolArgumentText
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

internal fun completedToolGroupSummary(tools: List<ChatToolActivity>): String {
  val items =
    tools
      .mapNotNull { it.activity }
      .filter { !it.suppressChannelProgress }
      .associateBy { it.toolCallId ?: it.itemId }
      .values
      .filter { it.isVisible }
  if (items.isEmpty()) return nativeString("Tool details")
  return items.groupingBy { if (it.status == "failed" || it.status == "blocked" || it.status == "skipped") nativeString("\${it.title} (\${it.status})", it.title, it.status) else it.title }.eachCount().entries.joinToString(", ") { (title, count) ->
    if (count == 1) title else nativeString("\$title ×\$count", title, count)
  }
}

internal fun JsonObject?.commandArgument(): String? = toolArgumentText("command") ?: toolArgumentText("cmd")

private fun ChatToolActivity.commandInput(): String? =
  arguments.commandArgument()
    ?: detail?.takeIf { it.startsWith("command: ") || it.startsWith("cmd: ") }?.substringAfter(": ")?.takeIf(String::isNotBlank)

private fun requestedLabel(command: String): String = nativeString("Requested: \$command", command)

internal fun completedCommandText(
  tool: ChatToolActivity,
  singleLine: Boolean = true,
): String? {
  val raw = tool.commandInput() ?: tool.requestedCommand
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
  val commandSummary: String?,
  val shellCommand: String?,
  val inputRequest: String?,
) {
  val commandCaption: String? get() = inputRequest?.let(::requestedLabel) ?: commandSummary
}

internal val ChatToolActivity.hasFailedOutcome: Boolean
  get() = if (activity != null || activityPrepared) activity?.status == "failed" else isError

internal fun completedToolResultPresentation(
  tool: ChatToolActivity,
  commandSummary: String? = null,
): CompletedToolResultPresentation {
  val result = tool.result?.takeIf { it.isNotBlank() }
  val isError = tool.hasFailedOutcome
  val command = completedToolKind(tool.name) == CompletedToolKind.Command
  val input = if (command) tool.commandInput() else null
  val recorded = tool.hasRecordedCommand && !tool.dispatcher && !tool.isError && tool.activity?.unpairedCall != true && tool.activity?.status !in setOf("blocked", "skipped")
  val shellCommand = if (input != null && recorded) completedCommandText(tool, singleLine = false)?.takeIf(String::isNotBlank) else null
  val hasDetail = if (command) input != null else tool.detail?.isNotBlank() == true
  val summary =
    if (command && input == null) {
      tool.requestedCommand?.let(::requestedLabel)
        ?: commandSummary?.takeIf(String::isNotBlank)
        ?: tool.detail?.substringAfter(": ")?.takeIf(String::isNotBlank)
    } else {
      null
    }
  return CompletedToolResultPresentation(
    expandable = result != null || hasDetail || summary != null || isError,
    commandSummary = summary,
    shellCommand = shellCommand,
    inputRequest = input.takeIf { shellCommand == null },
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
