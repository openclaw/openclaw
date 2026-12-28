package ai.openclaw.app.ui.chat

import ai.openclaw.app.asJsonStringOrNull
import ai.openclaw.app.chat.ChatPendingToolCall
import ai.openclaw.app.chat.ChatToolActivity
import ai.openclaw.app.chat.dispatcherNames
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.nonBlankString
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject

internal enum class CompletedToolKind { Command, Read, Edit, Write, Search, Fetch, Progress, Other }

private val summaryToolKinds =
  listOf(CompletedToolKind.Read, CompletedToolKind.Edit, CompletedToolKind.Command, CompletedToolKind.Search, CompletedToolKind.Fetch)

private fun normalizedToolName(name: String): String =
  name
    .trim()
    .lowercase()
    .removePrefix("mcp__openclaw__")
    .removePrefix("mcp_openclaw_")

private fun normalizedToolName(tool: ChatToolActivity): String =
  tool.activity
    ?.name
    ?.let(::normalizedToolName)
    ?.takeUnless { it.isEmpty() || it == "tool" || it in dispatcherNames }
    ?: normalizedToolName(tool.name)

internal fun summaryToolKind(tool: ChatToolActivity): CompletedToolKind {
  if (tool.activity?.commandBearing == true || (
      tool.activity == null && !tool.activityPrepared && tool.arguments
        ?.get("command")
        .asJsonStringOrNull()
        ?.isNotBlank() == true
    )
  ) {
    return CompletedToolKind.Command
  }
  val normalized = normalizedToolName(tool)
  return when (normalized) {
    "web_search" -> CompletedToolKind.Search
    "update_plan" -> CompletedToolKind.Progress
    else -> completedToolKind(normalized)
  }
}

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

internal fun ChatPendingToolCall.isRunning(
  tool: ChatToolActivity,
  waitingForApproval: Boolean,
) = !isComplete && !(waitingForApproval && summaryToolKind(tool) == CompletedToolKind.Command)

internal fun toolActivitySummary(
  item: ChatTimelineItem.ToolActivity,
  waitingForApproval: Boolean = false,
): String {
  val summaryTools =
    item.tools
      .filterNot { it.activity.activity?.suppressChannelProgress == true }
      .groupBy { it.identity }
      .map { (identity, rows) ->
        val live = item.liveTools[identity]
        when (live?.activity?.status) {
          "failed", "blocked", "skipped" -> rows.first()
          else -> rows.lastOrNull { it.activity.activityPrepared } ?: rows.last()
        }
      }
  return completedToolGroupSummary(summaryTools) { tool ->
    tool.identity !in item.settledToolKeys && item.liveTools[tool.identity]?.isRunning(tool.activity, waitingForApproval) != false
  }
}

internal fun hasToolActivityPresentation(
  item: ChatTimelineItem.ToolActivity,
  waitingForApproval: Boolean = false,
  summary: String? = null,
): Boolean =
  summary?.isNotEmpty() == true ||
    item.tools.any { entry ->
      val tool = entry.activity
      val kind = summaryToolKind(tool)
      val rawActive = tool.activity == null && !tool.activityPrepared && kind != CompletedToolKind.Progress && item.liveTools[entry.identity]?.isRunning(tool, waitingForApproval) == true
      rawActive ||
        if (kind == CompletedToolKind.Progress) {
          hasProgressReceipt(tool) ||
            (tool.arguments == null && completedToolResultPresentation(tool).expandable)
        } else {
          completedToolResultPresentation(tool).expandable
        }
    } || (summary ?: toolActivitySummary(item, waitingForApproval)).isNotEmpty()

internal fun completedToolGroupSummary(
  tools: List<ChatTimelineTool>,
  isRunning: (ChatTimelineTool) -> Boolean = { it.activity.activity?.status == "running" },
): String {
  val visible =
    tools.filter { entry ->
      val tool = entry.activity
      (tool.activity?.isVisible ?: !tool.activityPrepared) &&
        when (summaryToolKind(tool)) {
          CompletedToolKind.Progress -> tool.activity?.let { it.status != "completed" && it.status != "running" } ?: tool.isError
          CompletedToolKind.Other -> tool.activity != null || tool.isError
          else -> true
        }
    }
  val items =
    visible
      .filterNot { entry ->
        val tool = entry.activity
        val name = normalizedToolName(tool)
        (name == "toolsearch" || name == "tool_search") &&
          (tool.activity?.status == "completed" || (tool.activity == null && !tool.isError))
      }.ifEmpty { visible }
  val (summarized, named) =
    items.partition { entry ->
      val tool = entry.activity
      when (summaryToolKind(tool)) {
        CompletedToolKind.Other, CompletedToolKind.Progress -> false
        else -> tool.activity?.let { it.status == "completed" || it.status == "running" || (it.status == null && it.unpairedCall) } ?: !tool.isError
      }
    }
  val groups =
    summarized.groupBy { summaryToolKind(it.activity).let { kind -> if (kind == CompletedToolKind.Write) CompletedToolKind.Edit else kind } }
  val actions =
    summaryToolKinds.mapNotNull { kind ->
      val tools = groups[kind] ?: return@mapNotNull null
      val running = tools.any { it.activity.activity?.status == "running" && isRunning(it) }
      val completed = tools.any { it.activity.activity?.status == "completed" }
      when (kind) {
        CompletedToolKind.Command -> {
          when {
            running -> nativeString("Running commands")
            completed -> nativeString("Ran commands")
            else -> nativeString("Commands")
          }
        }

        CompletedToolKind.Read -> {
          when {
            running -> nativeString("Reading files")
            completed -> nativeString("Read files")
            else -> nativeString("File reads")
          }
        }

        CompletedToolKind.Edit, CompletedToolKind.Write -> {
          when {
            running -> nativeString("Changing files")
            completed -> nativeString("Changed files")
            else -> nativeString("File changes")
          }
        }

        CompletedToolKind.Search -> {
          when {
            running -> nativeString("Searching")
            completed -> nativeString("Searched")
            else -> nativeString("Searches")
          }
        }

        CompletedToolKind.Fetch -> {
          when {
            running -> nativeString("Fetching pages")
            completed -> nativeString("Fetched pages")
            else -> nativeString("Page fetches")
          }
        }

        CompletedToolKind.Progress, CompletedToolKind.Other -> {
          null
        }
      }
    }
  val titles =
    named
      .map { entry ->
        val tool = entry.activity
        val status = tool.activity?.status
        val title = (if (status == null) tool.activity?.summary?.takeIf { it.isNotBlank() } else null) ?: tool.activity?.title ?: completedToolDisplayName(tool.name)
        when {
          status == "failed" || status == "blocked" || status == "skipped" -> nativeString("\$title (\$status)", title, status)
          tool.activity == null && tool.isError -> nativeString("\$title (failed)", title)
          else -> title
        }
      }.distinct()
  return (actions + titles).joinToString(", ")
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

internal fun hasProgressReceipt(tool: ChatToolActivity): Boolean =
  tool.hasFailedOutcome || tool.activity?.status == "blocked" || tool.activity?.status == "skipped" ||
    (tool.arguments?.get("plan") as? JsonArray)?.any { it is JsonObject } == true ||
    !tool.arguments.nonBlankString("markdown").isNullOrBlank()

internal fun progressReceiptLabel(tool: ChatToolActivity): String {
  if (tool.activity?.status == "skipped") return nativeString("Skipped")
  if (tool.activity?.status == "blocked") return nativeString("Blocked")
  if (tool.hasFailedOutcome) return nativeString("Progress update failed")
  val args = tool.arguments ?: return nativeString("Progress update")
  val steps = (args["plan"] as? JsonArray)?.mapNotNull { it as? JsonObject }.orEmpty()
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
