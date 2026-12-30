package ai.openclaw.app.ui.chat

import ai.openclaw.app.asJsonStringOrNull
import ai.openclaw.app.chat.ChatPendingToolCall
import ai.openclaw.app.chat.ChatToolActivity
import ai.openclaw.app.chat.dispatcherNames
import ai.openclaw.app.chat.normalizedToolName
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.nonBlankString
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject

internal enum class CompletedToolKind { Command, Read, Edit, Write, Search, Fetch, Progress, Other }

private val summaryToolKinds =
  listOf(CompletedToolKind.Read, CompletedToolKind.Edit, CompletedToolKind.Command, CompletedToolKind.Search, CompletedToolKind.Fetch)

private fun summaryToolName(tool: ChatToolActivity): String =
  tool.activity
    ?.name
    ?.let(::normalizedToolName)
    ?.takeUnless { it.isEmpty() || it == "tool" || it in dispatcherNames }
    ?: normalizedToolName(tool.name)

internal fun summaryToolKind(tool: ChatToolActivity): CompletedToolKind = summaryToolKind(tool, summaryToolName(tool))

private fun summaryToolKind(
  tool: ChatToolActivity,
  normalized: String,
): CompletedToolKind {
  if (tool.activity?.commandBearing == true || (
      tool.activity == null && !tool.activityPrepared && tool.arguments
        ?.get("command")
        .asJsonStringOrNull()
        ?.isNotBlank() == true
    )
  ) {
    return CompletedToolKind.Command
  }
  return when (normalized) {
    "terminal" -> CompletedToolKind.Other
    "web_search" -> CompletedToolKind.Search
    "update_plan" -> CompletedToolKind.Progress
    else -> completedToolKind(normalized)
  }
}

internal fun completedToolKind(name: String): CompletedToolKind =
  when (normalizedToolName(name)) {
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
    "toolsearch", "tool_search" -> nativeString("Searches")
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
  val selected =
    if (item.tools.size <= 1) {
      if (item.tools
          .firstOrNull()
          ?.activity
          ?.activity
          ?.suppressChannelProgress == true
      ) {
        return ""
      }
      item.tools
    } else {
      val byIdentity = linkedMapOf<Pair<String, String?>, ChatTimelineTool>()
      for (entry in item.tools) {
        if (entry.activity.activity?.suppressChannelProgress == true) continue
        val identity = entry.identity
        val previous = byIdentity[identity]
        if (previous == null) {
          byIdentity[identity] = entry
          continue
        }
        if (!entry.activity.activityPrepared && previous.activity.activityPrepared) continue
        val previousOutcome = previous.activity.activity
        val exceptional =
          when (item.liveTools[identity]?.activity?.status) {
            "failed", "blocked", "skipped" -> {
              true
            }

            else -> {
              entry.activity.activity == null &&
                (
                  previous.activity.hasFailedOutcome ||
                    previousOutcome?.let { it.phase == "end" && it.status != "completed" && it.status != "running" && !it.unpairedCall } == true
                )
            }
          }
        if (!exceptional) byIdentity[identity] = entry
      }
      byIdentity.values
    }
  return completedToolGroupSummary(selected) { tool ->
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
          hasProgressContent(tool)
        } else {
          completedToolResultPresentation(tool).expandable
        }
    } || (summary ?: toolActivitySummary(item, waitingForApproval)).isNotEmpty()

private fun hasProgressContent(tool: ChatToolActivity): Boolean = hasProgressReceipt(tool) || (tool.arguments == null && completedToolResultPresentation(tool).expandable)

internal fun toolActivityDetails(tools: List<ChatTimelineTool>): List<ChatTimelineTool> {
  var details: MutableList<ChatTimelineTool>? = null
  tools.forEachIndexed { index, entry ->
    val tool = entry.activity
    val exceptional = tool.activity?.let { it.status != "completed" && it.status != "running" && !it.unpairedCall } == true
    if (summaryToolKind(tool) != CompletedToolKind.Progress || exceptional || hasProgressContent(tool)) {
      details?.add(entry)
    } else if (details == null) {
      details =
        ArrayList<ChatTimelineTool>(index + 1).apply {
          for (keptIndex in 0 until index) add(tools[keptIndex])
        }
    }
  }
  return details ?: tools
}

internal fun primaryToolActivityDetails(
  item: ChatTimelineItem.ToolActivity,
  details: List<ChatTimelineTool>,
): List<ChatTimelineTool> {
  if (details.size < 2) return details
  var primary: MutableList<ChatTimelineTool>? = null
  details.forEachIndexed { index, entry ->
    val tool = entry.activity
    val secondary =
      if (tool.activityPrepared && tool.activity == null && !tool.isError && normalizedToolName(tool.name) == "exec") {
        val identity = entry.identity
        val live = item.liveTools[identity]
        identity in item.settledToolKeys && live?.isComplete != false && live?.isError != true &&
          live?.activity?.let { it.status == "completed" && !it.unpairedCall } != false
      } else {
        false
      }
    if (secondary && !completedToolResultPresentation(tool).expandable) {
      if (primary == null) primary = ArrayList<ChatTimelineTool>(details.size).apply { for (keptIndex in 0 until index) add(details[keptIndex]) }
    } else {
      primary?.add(entry)
    }
  }
  return primary ?: details
}

internal fun completedToolGroupSummary(
  tools: Collection<ChatTimelineTool>,
  isRunning: (ChatTimelineTool) -> Boolean = { it.activity.activity?.status == "running" },
): String {
  var phases: IntArray? = null
  var titles: MutableSet<String>? = null
  var lookups: MutableList<ChatTimelineTool>? = null
  var hasPrimary = false

  fun include(
    entry: ChatTimelineTool,
    kind: CompletedToolKind,
  ) {
    val tool = entry.activity
    val status = tool.activity?.status
    val summarized =
      kind != CompletedToolKind.Other && kind != CompletedToolKind.Progress &&
        (tool.activity?.let { status == "completed" || status == "running" || (status == null && it.unpairedCall) } ?: !tool.isError)
    if (summarized) {
      val action = if (kind == CompletedToolKind.Write) CompletedToolKind.Edit else kind
      val current = phases ?: IntArray(CompletedToolKind.entries.size).also { phases = it }
      val phase =
        when {
          status == "running" && current[action.ordinal] != 3 && isRunning(entry) -> 3
          status == "completed" -> 2
          else -> 1
        }
      current[action.ordinal] = maxOf(current[action.ordinal], phase)
    } else {
      val preparedTitle = tool.activity?.title
      val title =
        (if (status == null) tool.activity?.summary?.takeIf { it.isNotBlank() } else null)
          ?: when {
            (preparedTitle == "ToolSearch" || preparedTitle == "Tool Search") && summaryToolName(tool).let { it == "toolsearch" || it == "tool_search" } -> completedToolDisplayName("ToolSearch")
            preparedTitle != null -> preparedTitle
            else -> completedToolDisplayName(tool.name)
          }
      val named =
        when {
          status == "failed" || status == "blocked" || status == "skipped" -> nativeString("\$title (\$status)", title, status)
          tool.activity == null && tool.isError -> nativeString("\$title (failed)", title)
          else -> title
        }
      (titles ?: linkedSetOf<String>().also { titles = it }).add(named)
    }
  }

  for (entry in tools) {
    val tool = entry.activity
    if (!(tool.activity?.isVisible ?: !tool.activityPrepared)) continue
    val name = summaryToolName(tool)
    val kind = summaryToolKind(tool, name)
    val lookup =
      (name == "toolsearch" || name == "tool_search") &&
        (tool.activity?.status == "completed" || (tool.activity == null && !tool.isError))
    val visible =
      when (kind) {
        CompletedToolKind.Progress -> tool.activity?.let { it.status != "completed" && it.status != "running" && !(it.status == null && it.unpairedCall) } ?: tool.isError
        CompletedToolKind.Other -> lookup || tool.activity != null || tool.isError
        else -> true
      }
    if (!visible) continue
    if (lookup) {
      if (!hasPrimary) (lookups ?: mutableListOf<ChatTimelineTool>().also { lookups = it }).add(entry)
    } else {
      hasPrimary = true
      lookups = null
      include(entry, kind)
    }
  }
  if (!hasPrimary) lookups?.forEach { include(it, summaryToolKind(it.activity)) }
  if (phases == null && titles == null) return ""
  return buildString {
    var separator = ""
    for (kind in summaryToolKinds) {
      val phase = phases?.get(kind.ordinal) ?: 0
      if (phase == 0) continue
      val action =
        when (kind) {
          CompletedToolKind.Command -> {
            when (phase) {
              3 -> nativeString("Running commands")
              2 -> nativeString("Ran commands")
              else -> nativeString("Commands")
            }
          }

          CompletedToolKind.Read -> {
            when (phase) {
              3 -> nativeString("Reading files")
              2 -> nativeString("Read files")
              else -> nativeString("File reads")
            }
          }

          CompletedToolKind.Edit, CompletedToolKind.Write -> {
            when (phase) {
              3 -> nativeString("Changing files")
              2 -> nativeString("Changed files")
              else -> nativeString("File changes")
            }
          }

          CompletedToolKind.Search -> {
            when (phase) {
              3 -> nativeString("Searching")
              2 -> nativeString("Searched")
              else -> nativeString("Searches")
            }
          }

          CompletedToolKind.Fetch -> {
            when (phase) {
              3 -> nativeString("Fetching pages")
              2 -> nativeString("Fetched pages")
              else -> nativeString("Page fetches")
            }
          }

          CompletedToolKind.Progress, CompletedToolKind.Other -> {
            continue
          }
        }
      append(separator).append(action)
      separator = ", "
    }
    titles?.forEach {
      append(separator).append(it)
      separator = ", "
    }
  }
}

internal fun completedCommandText(
  tool: ChatToolActivity,
  singleLine: Boolean = true,
): String? {
  val raw =
    tool.arguments
      ?.get("command")
      .asJsonStringOrNull()
      ?.takeIf { it.isNotBlank() }
      ?: tool.arguments
        ?.get("cmd")
        .asJsonStringOrNull()
        ?.takeIf { it.isNotBlank() }
      ?: tool.detail?.takeIf { it.startsWith("command: ") || it.startsWith("cmd: ") }?.substringAfter(": ")
  var command = raw?.trim()?.takeIf(String::isNotEmpty) ?: return null
  command = command.replace(Regex("^(?:/bin/)?(?:bash|zsh|sh)\\s+-lc\\s+"), "").trim()
  if (command.length >= 2 && command.first() == command.last() && command.first() in charArrayOf('\'', '"')) {
    command = command.substring(1, command.lastIndex)
  }
  return if (singleLine) {
    command
      .lineSequence()
      .firstOrNull { it.isNotBlank() }
      ?.trim()
      ?.takeIf(String::isNotEmpty)
  } else {
    command.takeIf { it.isNotBlank() }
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
  return CompletedToolResultPresentation(
    expandable =
      result != null || isError || tool.detail?.isNotBlank() == true ||
        (completedToolKind(tool.name) == CompletedToolKind.Command && completedCommandText(tool, singleLine = false)?.isNotBlank() == true),
    output = result ?: if (isError) nativeString("No output — tool failed.") else null,
    outputLabel = if (isError) nativeString("Tool error") else null,
    outcome =
      when {
        tool.activity?.status == "skipped" -> {
          nativeString("Skipped")
        }

        tool.activity?.status == "blocked" -> {
          nativeString("Blocked")
        }

        isError -> {
          nativeString("Failed")
        }

        else -> {
          tool.activity
            ?.takeIf { it.phase == "end" && it.status == null && !it.unpairedCall && it.isVisible }
            ?.summary
            ?.takeIf { it.isNotBlank() }
        }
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
