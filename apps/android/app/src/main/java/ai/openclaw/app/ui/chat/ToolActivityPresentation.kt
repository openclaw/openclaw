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

internal fun ChatToolActivity.toolPath(): String? = listOf("file_path", "path", "filePath", "notebook_path").firstNotNullOfOrNull { arguments.nonBlankString(it) }

private enum class ToolHeadlineKind { Reads, Changes, Commands, Searches, Fetches, Memory, MemoryReads, MemoryUpdates, MemoryReadUpdates, Messages, Waits, Questions, Other, ReadChanges }

private enum class ToolHeadlinePhase { Pending, Summary, Running }

private fun headlineAliasKind(name: String): ToolHeadlineKind =
  when (name) {
    "skills_read" -> ToolHeadlineKind.Reads
    "web_search", "skills_search", "memory_search", "knowledge_grep" -> ToolHeadlineKind.Searches
    "memory_get", "knowledge_record", "knowledge_records", "knowledge_lookup" -> ToolHeadlineKind.MemoryReads
    "knowledge_remember", "knowledge_edit_body", "knowledge_save_page", "knowledge_create_claim" -> ToolHeadlineKind.MemoryUpdates
    "sessions_send", "conversations_send" -> ToolHeadlineKind.Messages
    "agents_wait" -> ToolHeadlineKind.Waits
    "ask_user" -> ToolHeadlineKind.Questions
    else -> ToolHeadlineKind.Other
  }

internal fun completedToolGroupSummary(
  item: ChatTimelineItem.ToolActivity,
  labels: Map<String, String>,
  waitingForApproval: Boolean = false,
): String {
  val pending = 1
  val completed = 2
  val running = 4
  val phases = mutableMapOf<ToolHeadlineKind, Int>()
  for (entry in item.tools) {
    val prepared = entry.activity.activity
    if ((entry.activity.activityPrepared || prepared != null) && prepared?.isVisible != true) continue
    val name =
      entry.activity.name
        .trim()
        .lowercase()
        .removePrefix("mcp__openclaw__")
        .removePrefix("mcp_openclaw_")
    val toolKind = completedToolKind(name)
    val kind =
      when {
        toolKind == CompletedToolKind.Command && name != "terminal" -> ToolHeadlineKind.Commands
        name.firstOrNull()?.isWhitespace() == true -> ToolHeadlineKind.Other
        toolKind == CompletedToolKind.Read -> ToolHeadlineKind.Reads
        toolKind == CompletedToolKind.Edit || toolKind == CompletedToolKind.Write -> ToolHeadlineKind.Changes
        toolKind == CompletedToolKind.Search -> ToolHeadlineKind.Searches
        toolKind == CompletedToolKind.Fetch -> ToolHeadlineKind.Fetches
        else -> headlineAliasKind(name)
      }
    val phase =
      when {
        entry.recordedResultFailed == null && item.liveTools[entry.identity]?.isComplete == false && !(waitingForApproval && kind == ToolHeadlineKind.Commands) -> running
        entry.recordedResultFailed == false && (prepared?.status == "completed" || (!entry.activity.activityPrepared && prepared == null)) -> completed
        else -> pending
      }
    phases[kind] = (phases[kind] ?: 0) or phase
  }

  fun phase(bits: Int): ToolHeadlinePhase =
    when {
      (bits and running) != 0 -> ToolHeadlinePhase.Running
      (bits and completed) != 0 -> ToolHeadlinePhase.Summary
      else -> ToolHeadlinePhase.Pending
    }
  val reads = phases[ToolHeadlineKind.Reads]
  val changes = phases[ToolHeadlineKind.Changes]
  val hasCompletedFileWork = (((reads ?: 0) or (changes ?: 0)) and completed) != 0
  val combineFiles = reads != null && changes != null && phase(reads) == phase(changes)
  val meaningfulWork = phases.keys.any { it != ToolHeadlineKind.Other }
  val phrases =
    listOf(ToolHeadlineKind.Reads, ToolHeadlineKind.Changes, ToolHeadlineKind.Commands, ToolHeadlineKind.Searches, ToolHeadlineKind.Fetches, ToolHeadlineKind.Memory, ToolHeadlineKind.Messages, ToolHeadlineKind.Waits, ToolHeadlineKind.Questions, ToolHeadlineKind.Other).mapNotNull { kind ->
      if (combineFiles && kind == ToolHeadlineKind.Changes) return@mapNotNull null
      val label =
        if (kind == ToolHeadlineKind.Memory) {
          val updates = phases[ToolHeadlineKind.MemoryUpdates] ?: 0
          val memoryReads = phases[ToolHeadlineKind.MemoryReads] ?: 0
          if ((updates or memoryReads) == 0 || (hasCompletedFileWork && updates == 0 && memoryReads == completed)) return@mapNotNull null
          when {
            (updates and running) != 0 -> ToolHeadlineKind.MemoryUpdates to ToolHeadlinePhase.Running
            (memoryReads and running) != 0 -> ToolHeadlineKind.MemoryReads to ToolHeadlinePhase.Running
            (updates and completed) != 0 -> (if ((memoryReads and completed) != 0) ToolHeadlineKind.MemoryReadUpdates else ToolHeadlineKind.MemoryUpdates) to ToolHeadlinePhase.Summary
            (memoryReads and completed) != 0 -> ToolHeadlineKind.MemoryReads to ToolHeadlinePhase.Summary
            else -> ToolHeadlineKind.Memory to ToolHeadlinePhase.Pending
          }
        } else {
          val bits = phases[kind] ?: return@mapNotNull null
          if (bits == completed && ((kind == ToolHeadlineKind.Other && meaningfulWork) || (kind == ToolHeadlineKind.Searches && hasCompletedFileWork))) return@mapNotNull null
          val category = if (kind == ToolHeadlineKind.Reads && combineFiles) ToolHeadlineKind.ReadChanges else kind
          category to phase(bits)
        }
      nativeString(labels.getValue(label.first.name.replaceFirstChar { it.lowercase() } + label.second.name))
    }
  return phrases.mapIndexed { index, phrase -> if (index == 0) phrase else phrase.replaceFirstChar { it.lowercase() } }.joinToString(", ")
}

/** What still needs the reader after this stretch. An answered failure stays only in Activity. */
internal fun openOutcomeLabel(
  summary: String,
  item: ChatTimelineItem.ToolActivity,
): String {
  fun count(status: String) = item.tools.count { it.activity.activity?.isVisible == true && it.activity.activity.status == status }
  val failed = if (item.lastFailureMessageIndex < 0) 0 else item.tools.count { it.activity.hasFailedOutcome }
  val blocked = count("blocked")
  val skipped = count("skipped")
  return when {
    failed > 0 -> nativeString("\$summary · \$count failed", summary, failed)
    blocked > 0 -> nativeString("\$summary · \$count blocked", summary, blocked)
    skipped > 0 -> nativeString("\$summary · \$count skipped", summary, skipped)
    else -> summary
  }
}

/** Names the step in progress, for example "Reading launch notes.md". */
internal fun runningToolLabel(tool: ChatToolActivity): String {
  val file = tool.toolPath()?.substringAfterLast('/')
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

internal val ChatToolActivity.hasFailedOutcome: Boolean
  get() = if (activity != null || activityPrepared) activity?.status == "failed" else isError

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
