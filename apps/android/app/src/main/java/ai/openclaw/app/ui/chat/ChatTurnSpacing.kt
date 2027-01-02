package ai.openclaw.app.ui.chat

import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

private enum class ChatRowRole(
  val above: Dp = 0.dp,
  val below: Dp = 0.dp,
) {
  Request(above = 12.dp),
  Answer,

  /** The 48 dp target already carries its own air, so its neighbors sit closer. */
  Activity(above = (-5).dp, below = (-5).dp),

  /** Its last row already ends in space. */
  Incoming(above = (-5).dp),
  Event(above = 18.dp, below = 18.dp),
  Other,
}

private val ChatTimelineItem.rowRole: ChatRowRole
  get() =
    when (this) {
      is ChatTimelineItem.Message -> if (message.role.trim().equals("user", ignoreCase = true)) ChatRowRole.Request else ChatRowRole.Answer
      is ChatTimelineItem.StreamingAssistant -> ChatRowRole.Answer
      is ChatTimelineItem.OutboxCommand, is ChatTimelineItem.RecoveryOutboxCommand -> ChatRowRole.Request
      is ChatTimelineItem.ToolActivity, is ChatTimelineItem.WorkedSummary, ChatTimelineItem.Thinking -> ChatRowRole.Activity
      is ChatTimelineItem.SubagentWait -> ChatRowRole.Activity
      is ChatTimelineItem.DelegationReceipt, is ChatTimelineItem.IncomingMessages -> ChatRowRole.Incoming
      is ChatTimelineItem.SystemDivider, is ChatTimelineItem.SystemNotice, is ChatTimelineItem.CatalogLimit -> ChatRowRole.Event
      else -> ChatRowRole.Other
    }

private val rowGap = 14.dp

/** Space above [item]. [above] is the row before it, or null when a history control or nothing precedes it. */
internal fun chatRowSpacing(
  above: ChatTimelineItem?,
  item: ChatTimelineItem,
  startsList: Boolean,
  /** Someone else wrote it, so the side already separates the turn. */
  peer: Boolean = false,
): Dp {
  val role = if (peer) ChatRowRole.Other else item.rowRole
  if (above == null) return if (startsList) role.above.takeIf { role == ChatRowRole.Event } ?: 0.dp else rowGap + role.above
  val previous = above.rowRole
  val tight = if (previous == ChatRowRole.Activity && role == ChatRowRole.Answer) 6.dp else 0.dp
  return rowGap + previous.below + role.above - tight
}
