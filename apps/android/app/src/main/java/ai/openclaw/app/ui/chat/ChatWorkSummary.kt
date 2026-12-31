package ai.openclaw.app.ui.chat

import ai.openclaw.app.NodeApp
import ai.openclaw.app.chat.ChatDiffStat
import ai.openclaw.app.chat.ChatPendingToolCall
import ai.openclaw.app.chat.ChatToolActivity
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.automirrored.filled.List
import androidx.compose.material.icons.filled.Checklist
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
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
  val summary = completedToolGroupSummary(tools)
  val hasError = tools.any { it.hasFailedOutcome }
  val hasBlocked = tools.any { it.activity?.status == "blocked" }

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
        if (hasError || hasBlocked || running) {
          Text(
            text =
              if (hasError) {
                nativeString("Tool error")
              } else if (hasBlocked) {
                nativeString("Blocked")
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
