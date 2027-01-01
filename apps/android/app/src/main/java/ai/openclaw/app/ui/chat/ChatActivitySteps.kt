package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatDiffStat
import ai.openclaw.app.chat.ChatToolActivity
import ai.openclaw.app.i18n.nativeString

/** One entry of Activity: a tool call, or a note the agent wrote between two calls. */
internal sealed interface ChatActivityStep {
  /** Stable while a live call becomes a saved one, so an open step never changes under the reader. */
  val key: String

  data class Tool(
    override val key: String,
    val activity: ChatToolActivity,
    val running: Boolean,
    val settled: Boolean,
    val liveDiff: ChatDiffStat? = null,
  ) : ChatActivityStep

  data class Note(
    override val key: String,
    val text: String,
  ) : ChatActivityStep
}

/** Everything one activity line stands for, in the order it happened. */
internal fun ChatTimelineItem.activitySteps(waitingForApproval: Boolean = false): List<ChatActivityStep> =
  when (this) {
    is ChatTimelineItem.ToolActivity -> {
      tools.map { entry ->
        val live = liveTools[entry.identity]
        val held = waitingForApproval && completedToolKind(entry.activity.name) == CompletedToolKind.Command
        ChatActivityStep.Tool(
          key = entry.activity.toolCallId ?: entry.key,
          activity = entry.activity,
          running = live != null && !live.isComplete && !held,
          settled = live?.isComplete ?: (entry.identity in settledToolKeys),
          liveDiff = live?.liveDiff,
        )
      }
    }

    is ChatTimelineItem.WorkedSummary -> {
      work.flatMap { row ->
        if (row is ChatTimelineItem.Message) {
          val text = chatMessagePlainText(row.message.content.filter { it.toolActivity == null })
          if (text.isBlank()) emptyList() else listOf(ChatActivityStep.Note(row.message.entryId ?: row.message.id, text))
        } else {
          row.activitySteps()
        }
      }
    }

    else -> {
      emptyList()
    }
  }

private fun ChatToolActivity.toolFile(): String? = toolPath()?.substringAfterLast('/')

internal fun ChatActivityStep.Tool.title(): String {
  if (running) return runningToolLabel(activity)
  val fallback = activity.activity?.title ?: completedToolDisplayName(activity.name)
  return when (completedToolKind(activity.name)) {
    CompletedToolKind.Read -> {
      activity.toolFile()?.let { nativeString("Read \$name", it) } ?: fallback
    }

    CompletedToolKind.Edit -> {
      activity.toolFile()?.let { nativeString("Edited \$name", it) } ?: fallback
    }

    CompletedToolKind.Write -> {
      activity.toolFile()?.let { nativeString("Wrote \$name", it) } ?: fallback
    }

    CompletedToolKind.Command -> {
      completedCommandText(activity)?.let { nativeString("Ran \$command", it) } ?: fallback
    }

    CompletedToolKind.Progress -> {
      progressReceiptLabel(activity)
    }

    else -> {
      activity.detail
        ?.lineSequence()
        ?.firstOrNull()
        ?.substringAfter(": ")
        ?.takeIf(String::isNotBlank)
        ?.let { nativeString("\$tool · \$detail", fallback, it) } ?: fallback
    }
  }
}

/** Outcome and known duration. Null while the step runs or when the Gateway never reported an end. */
internal fun ChatActivityStep.Tool.status(): String? {
  if (running || !settled) return null
  val outcome =
    when {
      activity.activity?.status == "blocked" -> nativeString("Blocked")
      activity.activity?.status == "skipped" -> nativeString("Skipped")
      activity.activity != null && activity.activity.status == null -> null
      activity.hasFailedOutcome -> activity.exitCode?.takeIf { it != 0 }?.let { nativeString("Exit \$code", it) } ?: nativeString("Failed")
      else -> nativeString("Done")
    }
  return listOfNotNull(outcome, activity.durationMs?.takeIf { it > 0 }?.let(::formatChatDurationCompact)).joinToString(" · ").ifEmpty { null }
}
