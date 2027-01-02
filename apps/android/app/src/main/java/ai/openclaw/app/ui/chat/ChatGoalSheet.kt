package ai.openclaw.app.ui.chat

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatGoal
import ai.openclaw.app.chat.ChatGoalAction
import ai.openclaw.app.chat.ChatGoalChange
import ai.openclaw.app.chat.ChatGoalChangeState
import ai.openclaw.app.chat.ChatGoalStatus
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawOutlinedField
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawSectionLabel
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import androidx.annotation.DrawableRes
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import kotlin.math.roundToLong

internal class ChatGoalActions(
  val connected: Boolean,
  val running: Boolean,
  val canUpdate: Boolean,
  val canDelete: Boolean,
  val onSubmit: (ChatGoalAction) -> Unit,
  val onCheck: () -> Unit,
  val onDismissChange: () -> Unit,
)

/** The goal pill of [session], or null when the chat has no goal this app can show. */
@Composable
internal fun rememberChatGoal(
  viewModel: MainViewModel,
  session: ChatSessionEntry?,
  connected: Boolean,
  running: Boolean,
  writable: Boolean,
): (@Composable () -> Unit)? {
  val changes by viewModel.chatGoalChanges.collectAsState()
  val goal = session?.goal ?: return null
  val sessionId = session.sessionId
  val change = sessionId?.let(changes::get)?.takeIf { it.goalId == goal.id }
  // The refreshed session can confirm a change whose reply was lost.
  LaunchedEffect(change, goal) {
    if (change?.state == ChatGoalChangeState.Unconfirmed && change.action.isSavedIn(goal)) viewModel.dismissChatGoalChange(sessionId)
  }
  val actions =
    ChatGoalActions(
      connected = connected,
      running = running,
      canUpdate = writable && sessionId != null && viewModel.canChangeChatGoal(delete = false),
      canDelete = writable && sessionId != null && viewModel.canChangeChatGoal(delete = true),
      onSubmit = { viewModel.changeChatGoal(goal.id, it) },
      onCheck = viewModel::checkChatGoalChange,
      onDismissChange = { sessionId?.let(viewModel::dismissChatGoalChange) },
    )
  return { ChatGoalPill(goal, change, actions) }
}

private enum class GoalSurface { Details, Edit, Delete }

@Composable
internal fun ChatGoalPill(
  goal: ChatGoal,
  change: ChatGoalChange?,
  actions: ChatGoalActions,
) {
  var surface by rememberSaveable(goal.id) { mutableStateOf<GoalSurface?>(null) }
  val active = goal.status == ChatGoalStatus.Active
  ChatActivityPill(onClick = { surface = if (change?.action is ChatGoalAction.Edit) GoalSurface.Edit else GoalSurface.Details }) {
    Icon(symbol(if (active) R.drawable.ic_symbol_scope else R.drawable.ic_symbol_pause), contentDescription = null, modifier = Modifier.size(18.dp), tint = ClawTheme.colors.textMuted)
    ChatActivityPillLabel(goalPillLabel(goal.status), color = if (active) ClawTheme.colors.text else ClawTheme.colors.textMuted)
  }
  when (surface) {
    GoalSurface.Details -> {
      GoalDetails(goal, change, actions, onEdit = { surface = GoalSurface.Edit }, onDelete = { surface = GoalSurface.Delete }, onDismiss = { surface = null })
    }

    GoalSurface.Edit -> {
      GoalEditor(goal, change, actions, onDone = { surface = GoalSurface.Details }, onDismiss = { surface = null })
    }

    GoalSurface.Delete -> {
      ChatTaskSheet(
        title = nativeString("Delete goal?"),
        onDismissRequest = { surface = null },
        actions = {
          ClawTextButton(nativeString("Cancel"), { surface = GoalSurface.Details })
          ClawPrimaryButton(
            nativeString("Delete"),
            onClick = {
              surface = GoalSurface.Details
              actions.onSubmit(ChatGoalAction.Delete)
            },
          )
        },
      ) {
        Text(goal.objective, Modifier.padding(horizontal = 12.dp, vertical = 8.dp), style = ClawTheme.type.body)
      }
    }

    null -> {}
  }
}

@Composable
private fun GoalDetails(
  goal: ChatGoal,
  change: ChatGoalChange?,
  actions: ChatGoalActions,
  onEdit: () -> Unit,
  onDelete: () -> Unit,
  onDismiss: () -> Unit,
) {
  val active = goal.status == ChatGoalStatus.Active
  val unconfirmed = change?.state == ChatGoalChangeState.Unconfirmed || change?.state == ChatGoalChangeState.Checking
  val enabled = actions.connected && change?.busy != true && !unconfirmed
  ChatTaskSheet(
    title = nativeString("Goal"),
    onDismissRequest = onDismiss,
    subtitle = goalStatusLabel(goal.status),
    headerAction = if (actions.canUpdate) ({ ClawTextButton(nativeString("Edit"), onEdit, enabled = enabled) }) else null,
    leadingAction =
      if (actions.canDelete) {
        { ChatTaskSheetIconButton(symbol(R.drawable.ic_symbol_delete_outline), nativeString("Delete goal"), onDelete, enabled = enabled, tint = ClawTheme.colors.danger) }
      } else {
        null
      },
    actions =
      if (!actions.canUpdate || goal.status == ChatGoalStatus.Complete) {
        null
      } else if (active) {
        { ChatTaskSheetButton(nativeString("Pause"), symbol(R.drawable.ic_symbol_pause), { actions.onSubmit(ChatGoalAction.Pause) }, enabled = enabled) }
      } else {
        { ClawPrimaryButton(nativeString("Resume"), { actions.onSubmit(ChatGoalAction.Resume) }, enabled = enabled && !actions.running, icon = symbol(R.drawable.ic_symbol_play_arrow)) }
      },
  ) {
    GoalChangeStatus(change, actions)
    ChatTaskCard {
      Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(18.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
          Box(Modifier.size(40.dp).background(ClawTheme.colors.accentSoft, RoundedCornerShape(12.dp)), contentAlignment = Alignment.Center) {
            Icon(symbol(R.drawable.ic_symbol_scope), contentDescription = null, modifier = Modifier.size(22.dp), tint = ClawTheme.colors.selectedAccent)
          }
          Text(goal.objective, Modifier.weight(1f), style = ClawTheme.type.section.copy(fontSize = 17.sp, lineHeight = 23.sp, letterSpacing = (-0.2).sp))
        }
        GoalUsage(goal)
      }
    }
    goal.latestNote?.let { note ->
      Column(Modifier.padding(start = 16.dp, top = 16.dp, end = 16.dp, bottom = 4.dp).semantics(mergeDescendants = true) {}) {
        val style = ClawTheme.type.label.copy(lineHeight = 21.sp)
        Text(nativeString("Latest note"), style = style)
        Text(note, style = style.copy(fontWeight = FontWeight.Medium), color = ClawTheme.colors.textMuted)
      }
    }
  }
}

@Composable
private fun GoalUsage(goal: ChatGoal) {
  var nowMs by remember(goal.id) { mutableLongStateOf(System.currentTimeMillis()) }
  LaunchedEffect(goal.id, goal.stoppedAtMs) {
    while (goal.stoppedAtMs == null) {
      delay(1_000)
      nowMs = System.currentTimeMillis()
    }
  }
  val usage = goalUsageLabel(goal)
  Column(verticalArrangement = Arrangement.spacedBy(7.dp)) {
    goal.tokenBudget?.let { budget ->
      val fraction = (goal.tokensUsed.toFloat() / budget).coerceIn(0f, 1f)
      val label = nativeString("Token budget")
      Box(
        Modifier
          .fillMaxWidth()
          .height(4.dp)
          .clip(RoundedCornerShape(4.dp))
          .background(ClawTheme.colors.text.copy(alpha = 0.09f))
          .semantics {
            contentDescription = label
            progressBarRangeInfo = ProgressBarRangeInfo(fraction, 0f..1f)
          },
      ) {
        Box(Modifier.fillMaxWidth(fraction).fillMaxHeight().background(if (goal.status == ChatGoalStatus.Active) ClawTheme.colors.accent else ClawTheme.colors.textMuted, RoundedCornerShape(4.dp)))
      }
    }
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
      val style = ClawTheme.type.label.copy(fontWeight = FontWeight.Normal)
      Text(usage.orEmpty(), Modifier.weight(1f), style = style, color = ClawTheme.colors.textMuted)
      Text(formatGoalElapsed(goal.elapsedMs(nowMs)), style = style, color = ClawTheme.colors.textMuted)
    }
  }
}

@Composable
private fun GoalChangeStatus(
  change: ChatGoalChange?,
  actions: ChatGoalActions,
) {
  val spacing = Modifier.padding(horizontal = 8.dp, vertical = 4.dp)
  when {
    !actions.connected -> {
      ClawStatusStrip(nativeString("Reconnect to change the goal."), spacing, symbol(R.drawable.ic_symbol_cloud_off))
    }

    change == null -> {}

    change.state == ChatGoalChangeState.Sending -> {
      ClawStatusStrip(nativeString("Saving the goal"), spacing)
    }

    change.state == ChatGoalChangeState.Checking -> {
      ClawStatusStrip(nativeString("Checking the goal"), spacing)
    }

    change.state == ChatGoalChangeState.Rejected -> {
      ClawStatusStrip(nativeString("Couldn’t change the goal. Review its status and try again."), spacing, symbol(R.drawable.ic_symbol_error_outline), ClawStatus.Danger)
    }

    change.action is ChatGoalAction.Edit -> {
      ClawStatusStrip(nativeString("Couldn’t confirm the change."), spacing, symbol(R.drawable.ic_symbol_sync_problem), ClawStatus.Danger)
    }

    change.state == ChatGoalChangeState.NotSaved -> {
      ClawStatusStrip(nativeString("The saved goal hasn’t changed."), spacing, symbol(R.drawable.ic_symbol_sync_problem), ClawStatus.Danger)
    }

    else -> {
      ClawStatusStrip(nativeString("Couldn’t confirm the change."), spacing, symbol(R.drawable.ic_symbol_sync_problem), ClawStatus.Danger, actionLabel = nativeString("Check again"), onAction = actions.onCheck)
    }
  }
}

@Composable
private fun GoalEditor(
  goal: ChatGoal,
  change: ChatGoalChange?,
  actions: ChatGoalActions,
  onDone: () -> Unit,
  onDismiss: () -> Unit,
) {
  val edit = change?.takeIf { it.action is ChatGoalAction.Edit }
  // The confirmed text when editing began. Another client may replace it before this edit is saved.
  val startedFrom = rememberSaveable(goal.id) { goal.objective }
  var draft by rememberSaveable(goal.id) { mutableStateOf((edit?.action as? ChatGoalAction.Edit)?.objective ?: goal.objective) }
  var submitted by rememberSaveable(goal.id) { mutableStateOf(edit != null) }
  var empty by remember(goal.id) { mutableStateOf(false) }
  LaunchedEffect(edit, submitted) { if (submitted && edit == null) onDone() }

  val unconfirmed = edit?.state == ChatGoalChangeState.Unconfirmed || edit?.state == ChatGoalChangeState.Checking
  val changedElsewhere = goal.objective != startedFrom && goal.objective != draft.trim()
  val error =
    when {
      empty && draft.isBlank() -> nativeString("Enter an objective.")
      changedElsewhere -> nativeString("The saved goal changed. Save your edit to replace it.")
      edit?.state == ChatGoalChangeState.NotSaved -> nativeString("The saved goal hasn’t changed. Save your edit to try again.")
      else -> null
    }
  ChatTaskSheet(
    title = nativeString("Edit goal"),
    onDismissRequest = onDismiss,
    actions = {
      ClawTextButton(
        nativeString("Cancel"),
        onClick = {
          actions.onDismissChange()
          onDone()
        },
        enabled = edit?.busy != true,
      )
      if (unconfirmed) {
        ClawPrimaryButton(nativeString("Check again"), actions.onCheck, enabled = actions.connected && edit.busy.not())
      } else {
        ClawPrimaryButton(
          nativeString("Save"),
          onClick = {
            val objective = draft.trim()
            when {
              objective.isEmpty() -> {
                empty = true
              }

              objective == goal.objective -> {
                actions.onDismissChange()
                onDone()
              }

              else -> {
                submitted = true
                actions.onSubmit(ChatGoalAction.Edit(objective))
              }
            }
          },
          enabled = actions.connected && change?.busy != true,
        )
      }
    },
  ) {
    if (edit?.state != ChatGoalChangeState.NotSaved) GoalChangeStatus(edit, actions)
    if (unconfirmed || changedElsewhere) {
      ClawSectionLabel(nativeString("Last confirmed goal"), Modifier.padding(start = 12.dp, top = 16.dp, end = 12.dp, bottom = 6.dp))
      Column(Modifier.padding(horizontal = 12.dp, vertical = 8.dp).semantics(mergeDescendants = true) {}, verticalArrangement = Arrangement.spacedBy(3.dp)) {
        Text(goalStatusLabel(goal.status), style = ClawTheme.type.label.copy(fontWeight = FontWeight.Normal), color = ClawTheme.colors.textMuted)
        Text(goal.objective, style = ClawTheme.type.section)
      }
    }
    ClawOutlinedField(
      label = nativeString("Objective"),
      value = draft,
      onValueChange = { draft = it },
      enabled = edit?.busy != true && !unconfirmed,
      modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
      keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
      minLines = 2,
    )
    error?.let {
      Text(
        it,
        Modifier.padding(horizontal = 12.dp, vertical = 8.dp).semantics { liveRegion = LiveRegionMode.Polite },
        style = ClawTheme.type.label.copy(fontWeight = FontWeight.Normal),
        color = ClawTheme.colors.textMuted,
      )
    }
  }
}

@Composable
private fun symbol(
  @DrawableRes id: Int,
): ImageVector = ImageVector.vectorResource(id)

private fun goalPillLabel(status: ChatGoalStatus): String =
  when (status) {
    ChatGoalStatus.Active -> nativeString("Goal active")
    ChatGoalStatus.Paused -> nativeString("Goal paused")
    ChatGoalStatus.Blocked -> nativeString("Goal blocked")
    ChatGoalStatus.UsageLimited -> nativeString("Goal usage limit")
    ChatGoalStatus.BudgetLimited -> nativeString("Goal budget reached")
    ChatGoalStatus.Complete -> nativeString("Goal achieved")
  }

private fun goalStatusLabel(status: ChatGoalStatus): String =
  when (status) {
    ChatGoalStatus.Active -> nativeString("Active")
    ChatGoalStatus.Paused -> nativeString("Paused")
    ChatGoalStatus.Blocked -> nativeString("Blocked")
    ChatGoalStatus.UsageLimited -> nativeString("Usage limit reached")
    ChatGoalStatus.BudgetLimited -> nativeString("Budget reached")
    ChatGoalStatus.Complete -> nativeString("Achieved")
  }

private fun goalUsageLabel(goal: ChatGoal): String? =
  when {
    goal.tokenBudget != null -> nativeString("\$used/\$budget", formatGoalTokens(goal.tokensUsed), formatGoalTokens(goal.tokenBudget))
    goal.tokensUsed > 0 -> nativeString("\$used used", formatGoalTokens(goal.tokensUsed))
    else -> null
  }

// Same rounding as src/shared/session-goal-display.ts, so every client shows one number.
internal fun formatGoalTokens(value: Long): String {
  fun scaled(
    unit: Long,
    suffix: String,
  ): String {
    val tenths = (value * 10.0 / unit).roundToLong()
    return if (value >= unit * 10 || tenths % 10 == 0L) "${(value.toDouble() / unit).roundToLong()}$suffix" else "${tenths / 10}.${tenths % 10}$suffix"
  }
  return when {
    value < 1_000 -> value.coerceAtLeast(0).toString()
    value < 999_500 -> scaled(1_000, "k")
    else -> scaled(1_000_000, "m")
  }
}

internal fun formatGoalElapsed(elapsedMs: Long): String {
  val seconds = elapsedMs.coerceAtLeast(0) / 1_000
  val minutes = seconds / 60
  val hours = minutes / 60
  val days = hours / 24
  return when {
    seconds < 60 -> nativeString("\${seconds}s", seconds)
    minutes < 60 -> nativeString("\${minutes}m", minutes)
    hours < 24 && minutes % 60 == 0L -> nativeString("\${hours}h", hours)
    hours < 24 -> nativeString("\${hours}h \${minutes}m", hours, minutes % 60)
    else -> nativeString("\${days}d \${hours}h", days, hours % 24)
  }
}
