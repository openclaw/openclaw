package ai.openclaw.app.ui.chat

import ai.openclaw.app.NodeApp
import ai.openclaw.app.chat.ChatDiffStat
import ai.openclaw.app.chat.ChatPendingToolCall
import ai.openclaw.app.chat.ChatPlanStepStatus
import ai.openclaw.app.chat.ChatProgressCard
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.ChatToolActivity
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.relativeSessionTime
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.automirrored.filled.List
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Checklist
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import java.util.Locale

@Composable
internal fun ToolActivityDisclosure(
  item: ChatTimelineItem.ToolActivity,
  sessionKey: String,
  waitingForApproval: Boolean,
) {
  val tools = item.tools.map { it.activity }
  val stableKey = "$sessionKey:${item.disclosureKey}"
  if (tools.isEmpty()) return
  var expanded by rememberSaveable(stableKey) { mutableStateOf(false) }
  var showAll by rememberSaveable(stableKey) { mutableStateOf(false) }
  val labels = (LocalContext.current.applicationContext as NodeApp).toolActivityLabels
  val summary = completedToolGroupSummary(item, labels, waitingForApproval)
  val hasError = tools.any { it.hasFailedOutcome }
  val hasBlocked = tools.any { it.activity?.status == "blocked" }
  val hasSkipped = tools.any { it.activity?.status == "skipped" }

  fun ChatPendingToolCall.isRunning() = !isComplete && !(waitingForApproval && completedToolKind(name) == CompletedToolKind.Command)
  val running = item.liveTools.values.any { it.isRunning() }
  val state = if (expanded) nativeString("Expanded") else nativeString("Collapsed")
  // Remeasure disclosures immediately: nested size springs leave blank space
  // while the reverse-layout transcript readjusts its bottom anchor.
  Column(
    verticalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    Surface(
      onClick = {
        expanded = !expanded
        if (!expanded) showAll = false
      },
      modifier =
        Modifier
          .fillMaxWidth()
          .semantics(mergeDescendants = true) {
            role = Role.Button
            stateDescription = state
          },
      shape = RoundedCornerShape(4.dp),
      color = Color.Transparent,
      contentColor = ClawTheme.colors.textMuted,
    ) {
      Row(
        modifier = Modifier.fillMaxWidth().heightIn(min = 36.dp).padding(vertical = 6.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        Icon(
          imageVector = if (hasError) Icons.Default.Close else Icons.AutoMirrored.Filled.List,
          contentDescription = null,
          modifier = Modifier.size(16.dp),
          tint = if (hasError) ClawTheme.colors.danger else ClawTheme.colors.textMuted,
        )
        Text(text = nativeString("Tool activity"), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
        if (hasError || hasBlocked || hasSkipped || running) {
          Text(
            text =
              if (hasError) {
                nativeString("Tool error")
              } else if (hasBlocked) {
                nativeString("Blocked")
              } else if (hasSkipped) {
                nativeString("Skipped")
              } else {
                nativeString("OpenClaw is working")
              },
            style = ClawTheme.type.caption,
            color = if (hasError || hasBlocked) ClawTheme.colors.danger else ClawTheme.colors.textMuted,
          )
        }
        Text(
          text = summary,
          modifier = Modifier.weight(1f, fill = false),
          style = ClawTheme.type.caption.copy(fontWeight = FontWeight.Normal),
          color = ClawTheme.colors.textMuted,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
        )
        Icon(
          imageVector = if (expanded) Icons.Default.KeyboardArrowUp else Icons.AutoMirrored.Filled.KeyboardArrowRight,
          contentDescription = null,
          modifier = Modifier.size(16.dp),
          tint = ClawTheme.colors.textMuted,
        )
      }
    }
    if (expanded) {
      val guideColor = ClawTheme.colors.border
      Column(
        modifier =
          Modifier
            .padding(start = 7.dp)
            .drawBehind {
              drawLine(
                color = guideColor,
                start = Offset(0f, 0f),
                end = Offset(0f, size.height),
                strokeWidth = 1.dp.toPx(),
              )
            }.padding(start = 12.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
      ) {
        (if (showAll) item.tools else item.tools.take(COMPLETED_TOOL_DETAIL_LIMIT)).forEach { entry ->
          val tool = entry.activity
          val toolKey = entry.identity
          val rowKey = tool.toolCallId?.takeIf { id -> tools.count { it.toolCallId == id } == 1 }?.let { it to it } ?: item.liveTools[toolKey]?.presentationId?.let { it to tool.toolCallId } ?: toolKey
          key(rowKey) {
            val live = item.liveTools[toolKey]
            ToolActivityItem(
              tool = tool,
              running = live?.isRunning() == true,
              liveDiff = live?.liveDiff,
              saveableKey = rowKey,
              parentStableKey = stableKey,
            )
          }
        }
        if (!showAll && tools.size > COMPLETED_TOOL_DETAIL_LIMIT) {
          Surface(
            onClick = { showAll = true },
            modifier = Modifier.fillMaxWidth().semantics { role = Role.Button },
            shape = RoundedCornerShape(4.dp),
            color = Color.Transparent,
            contentColor = ClawTheme.colors.textMuted,
          ) {
            Row(
              modifier = Modifier.heightIn(min = ClawTheme.spacing.touchTarget).padding(vertical = 12.dp),
              horizontalArrangement = Arrangement.spacedBy(8.dp),
              verticalAlignment = Alignment.CenterVertically,
            ) {
              Text(
                text = nativeString("Show all \${count} tools", tools.size),
                modifier = Modifier.weight(1f, fill = false),
                style = ClawTheme.type.caption,
              )
              Icon(
                imageVector = Icons.Default.KeyboardArrowDown,
                contentDescription = null,
                modifier = Modifier.size(16.dp),
              )
            }
          }
        }
      }
    }
  }
}

@Composable
private fun ToolActivityItem(
  tool: ChatToolActivity,
  running: Boolean,
  liveDiff: ChatDiffStat?,
  saveableKey: Pair<String, String?>,
  parentStableKey: String,
) {
  val kind = completedToolKind(tool.name)
  if (kind == CompletedToolKind.Progress) {
    ProgressToolReceipt(tool)
    return
  }
  val context = LocalContext.current
  val toolDisplayConfig = remember(context) { (context.applicationContext as NodeApp).toolDisplayConfig }
  var expanded by rememberSaveable(parentStableKey, saveableKey) { mutableStateOf(false) }
  val resultPresentation = completedToolResultPresentation(tool)
  val isError = tool.hasFailedOutcome
  val outcome = resultPresentation.outcome ?: if (running) nativeString("OpenClaw is working") else null
  val preview =
    tool.detail
      ?.lineSequence()
      ?.firstOrNull { it.isNotBlank() }
      ?.trim()
  val summary =
    if (kind == CompletedToolKind.Command) {
      completedCommandText(tool) ?: tool.activity?.title ?: completedToolDisplayName(tool.name)
    } else {
      val name = completedToolDisplayName(tool.name)
      preview?.substringAfter(": ", preview)?.let { "$name · $it" } ?: name
    }
  val expandable = resultPresentation.expandable
  val state = if (expanded) nativeString("Expanded") else nativeString("Collapsed")
  Column(
    verticalArrangement = Arrangement.spacedBy(3.dp),
  ) {
    Surface(
      modifier =
        Modifier
          .fillMaxWidth()
          .then(if (expandable) Modifier.clickable { expanded = !expanded } else Modifier)
          .semantics(mergeDescendants = true) {
            if (expandable) {
              role = Role.Button
              stateDescription = state
            }
          },
      color = Color.Transparent,
      contentColor = ClawTheme.colors.textMuted,
    ) {
      Row(
        modifier = Modifier.fillMaxWidth().heightIn(min = 36.dp).padding(vertical = 6.dp),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        Icon(
          imageVector =
            if (isError) {
              Icons.Default.Close
            } else {
              toolDisplayConfig.iconForTool(tool.name, kind)
            },
          contentDescription = null,
          modifier = Modifier.size(16.dp),
          tint = if (isError) ClawTheme.colors.danger else ClawTheme.colors.textMuted,
        )
        outcome?.let {
          Text(text = it, style = ClawTheme.type.caption, color = if (isError || tool.activity?.status == "blocked") ClawTheme.colors.danger else ClawTheme.colors.textMuted)
        }
        Row(
          modifier = Modifier.weight(1f),
          horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
          if (kind == CompletedToolKind.Command) {
            Text(
              text = nativeString("\$"),
              modifier = Modifier.alignByBaseline().padding(end = 2.dp),
              style = ClawTheme.type.caption.copy(fontFamily = FontFamily.Monospace),
              color = ClawTheme.colors.textMuted,
            )
          }
          Text(
            text = summary,
            modifier = Modifier.weight(1f).alignByBaseline(),
            style = ClawTheme.type.caption.copy(fontWeight = FontWeight.Normal),
            color = ClawTheme.colors.textMuted,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
          )
        }
        liveDiff?.let { DiffStatChips(it) }
        if (expandable) {
          Icon(
            imageVector = if (expanded) Icons.Default.KeyboardArrowUp else Icons.AutoMirrored.Filled.KeyboardArrowRight,
            contentDescription = null,
            modifier = Modifier.size(15.dp),
            tint = ClawTheme.colors.textSubtle,
          )
        }
      }
    }
    if (expanded && kind == CompletedToolKind.Command) {
      CompletedCommandOutput(tool)
    } else if (expanded) {
      tool.detail?.let { detail ->
        Text(
          text = detail,
          modifier = Modifier.padding(start = 2.dp, end = 8.dp),
          style = ClawTheme.type.caption,
          color = ClawTheme.colors.textMuted,
          maxLines = 4,
          overflow = TextOverflow.Ellipsis,
        )
      }
      resultPresentation.output?.let { result ->
        resultPresentation.outputLabel?.let { label ->
          Text(
            text = label,
            modifier = Modifier.padding(start = 2.dp, end = 8.dp),
            style = ClawTheme.type.caption.copy(fontWeight = FontWeight.SemiBold),
            color = ClawTheme.colors.textMuted,
          )
        }
        Text(
          text = result,
          modifier = Modifier.padding(start = 2.dp, end = 8.dp, bottom = 5.dp),
          style = ClawTheme.type.caption,
          color = ClawTheme.colors.textSubtle,
          maxLines = 12,
          overflow = TextOverflow.Ellipsis,
        )
      }
      resultPresentation.outcome?.let { outcome ->
        Text(
          text = outcome,
          modifier = Modifier.padding(start = 2.dp, end = 8.dp, bottom = 5.dp),
          style = ClawTheme.type.caption,
          color = ClawTheme.colors.textMuted,
        )
      }
    }
  }
}

@Composable
private fun CompletedCommandOutput(tool: ChatToolActivity) {
  val resultPresentation = completedToolResultPresentation(tool)
  val shellShape = RoundedCornerShape(14.dp)
  Column(
    modifier =
      Modifier
        .fillMaxWidth()
        .padding(top = 5.dp, bottom = 8.dp)
        .border(1.dp, ClawTheme.colors.border, shellShape)
        .clip(shellShape)
        .heightIn(max = 360.dp)
        .verticalScroll(rememberScrollState())
        .padding(horizontal = 14.dp, vertical = 12.dp),
  ) {
    SelectionContainer {
      Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
          Text(
            text = nativeString("\$"),
            style = ClawTheme.type.caption.copy(fontFamily = FontFamily.Monospace),
            color = ClawTheme.colors.textMuted,
          )
          Text(
            text = completedCommandText(tool, singleLine = false).orEmpty(),
            modifier = Modifier.weight(1f),
            style = ClawTheme.type.caption.copy(fontFamily = FontFamily.Monospace),
            color = ClawTheme.colors.text,
          )
        }
        resultPresentation.output?.let { result ->
          Text(
            text = result,
            style = ClawTheme.type.caption.copy(fontFamily = FontFamily.Monospace),
            color = ClawTheme.colors.text,
          )
        }
        resultPresentation.outcome?.let { outcome ->
          Text(
            text = outcome,
            style = ClawTheme.type.caption,
            color = ClawTheme.colors.textMuted,
          )
        }
      }
    }
  }
}

@Composable
private fun ProgressToolReceipt(tool: ChatToolActivity) {
  Row(
    modifier = Modifier.fillMaxWidth().heightIn(min = 36.dp).padding(vertical = 6.dp),
    horizontalArrangement = Arrangement.spacedBy(8.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Icon(
      imageVector = Icons.Default.Checklist,
      contentDescription = null,
      modifier = Modifier.size(16.dp),
      tint = ClawTheme.colors.textMuted,
    )
    Text(
      text = progressReceiptLabel(tool),
      modifier = Modifier.weight(1f),
      style = ClawTheme.type.caption.copy(fontWeight = FontWeight.Normal),
      color = ClawTheme.colors.textMuted,
      maxLines = 1,
      overflow = TextOverflow.Ellipsis,
    )
  }
}

private const val COMPLETED_TOOL_DETAIL_LIMIT = 20

internal fun readableToolName(name: String): String =
  name
    .trim()
    .replace('_', ' ')
    .replace('.', ' ')
    .split(Regex("\\s+"))
    .filter(String::isNotEmpty)
    .joinToString(" ") { word -> word.replaceFirstChar { it.titlecase(Locale.US) } }
    .ifEmpty { nativeString("Tool") }

@Composable
private fun DiffStatChips(diff: ChatDiffStat) {
  Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
    if (diff.added > 0) {
      DiffStatChip(text = nativeString("+\${diff.added}", diff.added), color = ClawTheme.colors.success, background = ClawTheme.colors.successSoft)
    }
    if (diff.removed > 0) {
      DiffStatChip(text = nativeString("−\${diff.removed}", diff.removed), color = ClawTheme.colors.danger, background = ClawTheme.colors.dangerSoft)
    }
  }
}

@Composable
private fun DiffStatChip(
  text: String,
  color: Color,
  background: Color,
) {
  Surface(shape = RoundedCornerShape(ClawTheme.radii.control), color = background) {
    Text(
      text = text,
      modifier = Modifier.padding(horizontal = 5.dp, vertical = 1.dp),
      style = ClawTheme.type.caption.copy(fontWeight = FontWeight.SemiBold),
      color = color,
      maxLines = 1,
    )
  }
}

internal fun progressCardIsComplete(
  card: ChatProgressCard,
  hasActiveRun: Boolean,
): Boolean =
  if (card.steps.isEmpty()) {
    !hasActiveRun
  } else {
    card.steps.all { it.status == ChatPlanStepStatus.Completed }
  }

internal fun progressCardIsPaused(
  card: ChatProgressCard,
  activeRunCount: Int,
  session: ChatSessionEntry?,
): Boolean =
  card.steps.any { it.status == ChatPlanStepStatus.InProgress } &&
    activeRunCount == 0 &&
    session?.hasActiveSubagentRun != true

@Composable
internal fun ProgressCardPill(
  card: ChatProgressCard,
  hasActiveRun: Boolean,
  paused: Boolean,
  modifier: Modifier = Modifier,
  attachedToComposer: Boolean = false,
) {
  val steps = card.steps
  val currentStep =
    steps.firstOrNull { it.status == ChatPlanStepStatus.InProgress }
      ?: steps.firstOrNull { it.status == ChatPlanStepStatus.Pending }
      ?: steps.lastOrNull { it.status == ChatPlanStepStatus.Completed }
  val complete = progressCardIsComplete(card, hasActiveRun)
  val currentPosition = if (complete) steps.size else (steps.indexOf(currentStep) + 1).coerceAtLeast(1)
  var expanded by rememberSaveable { mutableStateOf(false) }
  LaunchedEffect(complete) {
    if (complete) expanded = false
  }
  val activityTime = relativeSessionTime(card.updatedAt.takeIf { it > 0L } ?: System.currentTimeMillis())
  val activityLabel =
    if (complete) {
      nativeString("Completed \$activityTime", activityTime)
    } else {
      nativeString("Updated \$activityTime", activityTime)
    }
  val expandedActivityLabel =
    if (steps.isEmpty()) {
      activityLabel
    } else {
      nativeString("\$activityLabel \u00b7 \$currentPosition/\${steps.size}", activityLabel, currentPosition, steps.size)
    }

  val attachedShape = RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp)
  val baseModifier = modifier.fillMaxWidth().heightIn(max = 240.dp).testTag("chat-progress-card")
  val progressModifier =
    if (attachedToComposer) {
      baseModifier
        .clip(attachedShape)
        .background(ClawTheme.colors.surface)
        .border(1.dp, ClawTheme.colors.borderStrong, attachedShape)
        .padding(bottom = 18.dp)
    } else {
      baseModifier
    }
  Column(modifier = progressModifier) {
    Surface(
      onClick = { expanded = !expanded },
      modifier = Modifier.fillMaxWidth().heightIn(min = 42.dp),
      shape = RoundedCornerShape(0.dp),
      color = Color.Transparent,
      contentColor = ClawTheme.colors.text,
    ) {
      Row(
        modifier = Modifier.fillMaxWidth().padding(start = 12.dp, end = 15.dp, top = 8.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
      ) {
        if (!expanded) {
          when {
            complete -> {
              Icon(
                imageVector = Icons.Default.Check,
                contentDescription = nativeString("Completed"),
                modifier = Modifier.size(14.dp),
                tint = ClawTheme.colors.success,
              )
            }

            currentStep != null -> {
              PlanStepMarker(status = currentStep.status, paused = paused)
            }

            else -> {
              Box(modifier = Modifier.width(14.dp))
            }
          }
        }
        Text(
          text = if (expanded) nativeString("Task progress") else currentStep?.step ?: nativeString("Progress note"),
          style = ClawTheme.type.caption.copy(fontWeight = if (expanded) FontWeight.SemiBold else FontWeight.Medium),
          color = ClawTheme.colors.text,
          modifier = Modifier.weight(1f),
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
        )
        if (expanded || steps.isNotEmpty()) {
          Text(
            text = if (expanded) expandedActivityLabel else nativeString("\$currentPosition/\${steps.size}", currentPosition, steps.size),
            style = if (expanded) ClawTheme.type.caption.copy(fontWeight = FontWeight.Medium) else ClawTheme.type.caption,
            color = ClawTheme.colors.textMuted,
            maxLines = 1,
          )
        }
        Icon(
          imageVector = if (expanded) Icons.Default.KeyboardArrowUp else Icons.AutoMirrored.Filled.KeyboardArrowRight,
          contentDescription = if (expanded) nativeString("Collapse progress card") else nativeString("Expand progress card"),
          modifier = Modifier.size(18.dp),
          tint = ClawTheme.colors.textMuted,
        )
      }
    }

    if (expanded) {
      Column(
        modifier =
          Modifier
            .weight(1f, fill = false)
            .fillMaxWidth()
            .verticalScroll(rememberScrollState())
            .padding(start = 12.dp, end = 16.dp, bottom = 14.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        card.markdown?.let { markdown ->
          ChatMarkdown(
            text = markdown,
            textColor = ClawTheme.colors.text,
            isStreaming = false,
            progressBars = true,
          )
        }
        steps.forEach { step ->
          val textColor =
            when (step.status) {
              ChatPlanStepStatus.Completed -> ClawTheme.colors.textMuted
              ChatPlanStepStatus.InProgress -> if (paused) ClawTheme.colors.textMuted else ClawTheme.colors.text
              ChatPlanStepStatus.Pending -> ClawTheme.colors.textSubtle
            }
          val textStyle =
            when (step.status) {
              ChatPlanStepStatus.InProgress -> if (paused) ClawTheme.type.caption else ClawTheme.type.label
              else -> ClawTheme.type.caption
            }
          Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
          ) {
            PlanStepMarker(status = step.status, paused = paused)
            Text(text = step.step, style = textStyle, color = textColor)
          }
        }
      }
    }
  }
}

@Composable
private fun PlanStepMarker(
  status: ChatPlanStepStatus,
  paused: Boolean,
) {
  Box(modifier = Modifier.width(14.dp), contentAlignment = Alignment.Center) {
    if (status == ChatPlanStepStatus.Completed) {
      Text(
        text = "✓",
        style = ClawTheme.type.caption.copy(fontWeight = FontWeight.Bold),
        color = ClawTheme.colors.success,
      )
    } else if (status == ChatPlanStepStatus.InProgress && paused) {
      Icon(
        imageVector = Icons.Default.Pause,
        contentDescription = nativeString("Paused"),
        modifier = Modifier.size(14.dp),
        tint = ClawTheme.colors.textMuted,
      )
    } else {
      Box(modifier = Modifier.size(8.dp).background(if (status == ChatPlanStepStatus.InProgress) ClawTheme.colors.primary else ClawTheme.colors.textSubtle, CircleShape))
    }
  }
}
