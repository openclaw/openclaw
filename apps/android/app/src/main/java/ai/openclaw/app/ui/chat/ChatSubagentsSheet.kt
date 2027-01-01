package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatHistory
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.chat.ChatSubagent
import ai.openclaw.app.chat.ChatSubagentState
import ai.openclaw.app.chat.ChatSwarmDot
import ai.openclaw.app.chat.ChatSwarmDotStatus
import ai.openclaw.app.chat.ChatSwarmGroup
import ai.openclaw.app.chat.ChatSwarmPhase
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawLoadingState
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawSpinner
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** Where the delegated work sheet is. A child opened from a list goes back to that list. */
internal data class ChatSubagentRoute(
  val list: Boolean = false,
  val groupId: String? = null,
  val child: ChatSubagent? = null,
)

@Composable
internal fun ChatSubagentsPill(
  children: List<ChatSubagent>,
  onOpen: () -> Unit,
) {
  val count = children.size
  ChatActivityPill(onClick = onOpen, contentDescription = if (count == 1) nativeString("1 subagent working") else nativeString("\$count subagents working", count)) {
    SubagentMarks(children.map { it.key })
    ChatActivityPillLabel(nativeString("\$count working", count))
  }
}

@Composable
internal fun ChatSwarmPill(
  group: ChatSwarmGroup,
  onOpen: () -> Unit,
) {
  val summary = group.summary()
  ChatActivityPill(onClick = onOpen, contentDescription = listOf(nativeString("Swarm"), group.label, summary).joinToString(", ")) {
    SubagentGlyph(18.dp, ClawTheme.colors.textMuted)
    ChatActivityPillLabel(group.label)
    ChatActivityPillDetail(summary)
  }
}

@Composable
internal fun ChatSubagentsSheet(
  route: ChatSubagentRoute,
  onRoute: (ChatSubagentRoute?) -> Unit,
  children: List<ChatSubagent>,
  groups: List<ChatSwarmGroup>,
  canStop: Boolean,
  onStop: suspend (ChatSubagent) -> Unit,
  readTranscript: suspend (String) -> ChatHistory,
) {
  val group = route.groupId?.let { id -> groups.firstOrNull { it.groupId == id } }
  val opened = route.child
  var observedRun by remember(opened?.key, opened?.runId) { mutableStateOf<String?>(null) }
  val selectedRun = opened?.runId ?: observedRun
  val row =
    when {
      opened == null || opened.state.finished -> opened
      group != null -> group.phases.firstNotNullOfOrNull { phase -> phase.workers.firstOrNull { it.key == opened.key } }?.asSubagent()
      route.groupId != null -> null
      else -> children.firstOrNull { it.key == opened.key }
    }
  val child =
    when {
      row == null || opened == null -> null
      selectedRun != null && row.runId != null && row.runId != selectedRun -> null
      !opened.state.finished && opened.startedAt != null && row.startedAt != opened.startedAt -> null
      row.runId == null && !row.state.finished -> row.copy(runId = selectedRun)
      else -> row
    }
  // A child opened before its run was known keeps the first one the Gateway names.
  LaunchedEffect(child?.key, child?.runId) { if (selectedRun == null) observedRun = child?.runId }
  var confirming by rememberSaveable(child?.key, child?.runId) { mutableStateOf(false) }
  var stopping by remember(child?.key, child?.runId) { mutableStateOf(false) }
  var stopFailed by remember(child?.key, child?.runId) { mutableStateOf(false) }
  val scope = rememberCoroutineScope()
  val stoppable = child != null && canStop && !child.state.finished && !child.runId.isNullOrBlank()
  if ((route.groupId != null && group == null) || (opened != null && child == null)) {
    LaunchedEffect(route) { onRoute(if (route.list || group != null) route.copy(child = null) else null) }
    return
  }
  ChatTaskSheet(
    title =
      when {
        child == null -> group?.label ?: nativeString("Subagents")
        confirming && stoppable -> nativeString("Stop “\$name”?", child.name)
        else -> child.name
      },
    subtitle = group?.takeIf { child == null }?.summary(),
    onDismissRequest = { onRoute(null) },
    onBack =
      when {
        confirming && stoppable -> ({ confirming = false })
        child != null && (route.list || route.groupId != null) -> ({ onRoute(route.copy(child = null)) })
        else -> null
      },
    actions =
      if (!stoppable) {
        null
      } else if (confirming) {
        {
          ClawTextButton(nativeString("Cancel"), { confirming = false }, enabled = !stopping)
          ClawPrimaryButton(nativeString("Stop subagent"), loading = stopping, enabled = !stopping, onClick = {
            stopping = true
            stopFailed = false
            scope.launch {
              try {
                onStop(child)
                confirming = false
              } catch (cancelled: CancellationException) {
                throw cancelled
              } catch (_: Exception) {
                stopFailed = true
              } finally {
                stopping = false
              }
            }
          })
        }
      } else {
        { ChatTaskSheetButton(nativeString("Stop subagent"), ImageVector.vectorResource(R.drawable.ic_symbol_stop), { confirming = true }) }
      },
  ) {
    when {
      confirming && stoppable -> {
        SheetNote(nativeString("This won’t stop the other subagents."))
        if (stopFailed) SheetNote(nativeString("Couldn’t stop this subagent. Try again."))
      }

      child != null -> {
        key(child.key, child.runId) {
          SubagentDetail(child, readTranscript) { runId ->
            if (selectedRun == null) {
              observedRun = runId
            } else if (runId != selectedRun) {
              onRoute(if (route.list || group != null) route.copy(child = null) else null)
            }
          }
        }
      }

      group != null -> {
        SwarmPhases(group) { worker -> onRoute(route.copy(child = worker)) }
      }

      else -> {
        SubagentList(children) { onRoute(route.copy(child = it)) }
      }
    }
  }
}

@Composable
private fun SubagentList(
  children: List<ChatSubagent>,
  onOpen: (ChatSubagent) -> Unit,
) {
  var finished by rememberSaveable { mutableStateOf(false) }
  val (done, live) = children.partition { it.state.finished }
  Row(
    Modifier
      .fillMaxWidth()
      .padding(top = 2.dp, bottom = 14.dp)
      .background(ClawTheme.colors.text.copy(alpha = 0.06f), CircleShape)
      .padding(3.dp)
      .selectableGroup(),
    horizontalArrangement = Arrangement.spacedBy(2.dp),
  ) {
    SubagentTab(nativeString("Running"), live.size, selected = !finished) { finished = false }
    SubagentTab(nativeString("Finished"), done.size, selected = finished) { finished = true }
  }
  val shown = if (finished) done else live
  if (shown.isEmpty()) {
    SheetNote(if (finished) nativeString("No finished subagents") else nativeString("No subagents running"))
  } else {
    ChatTaskCard {
      shown.forEachIndexed { index, child ->
        if (index > 0) ChatTaskCardDivider()
        SubagentRow(child, { onOpen(child) }, PaddingValues(horizontal = 14.dp, vertical = 10.dp), spacing = 12.dp)
      }
    }
  }
}

@Composable
private fun RowScope.SubagentTab(
  label: String,
  count: Int,
  selected: Boolean,
  onSelect: () -> Unit,
) {
  val style = ClawTheme.type.label.copy(lineHeight = 21.sp)
  val shape = if (selected) Modifier.shadow(1.dp, CircleShape).background(ClawTheme.colors.surface, CircleShape).border(1.dp, ClawTheme.colors.hairline, CircleShape) else Modifier
  Row(
    Modifier
      .weight(1f)
      .then(shape)
      .clip(CircleShape)
      .selectable(selected = selected, role = Role.Tab, onClick = onSelect)
      .heightIn(min = 48.dp)
      .padding(horizontal = 8.dp),
    horizontalArrangement = Arrangement.spacedBy(5.dp, Alignment.CenterHorizontally),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Text(label, style = style.copy(fontWeight = FontWeight.SemiBold), color = if (selected) ClawTheme.colors.text else ClawTheme.colors.textMuted)
    Text(count.toString(), style = style.copy(fontWeight = FontWeight.Medium), color = ClawTheme.colors.textMuted)
  }
}

private const val WRITING_REFRESH_MS = 2_000L

/** The task this child received and what it answered. Its chat stays unselected. */
@Composable
private fun SubagentDetail(
  child: ChatSubagent,
  readTranscript: suspend (String) -> ChatHistory,
  onActiveRun: (String) -> Unit,
) {
  var attempt by remember(child.key) { mutableIntStateOf(0) }
  var messages by remember(child.key) { mutableStateOf<List<ChatMessage>?>(null) }
  var failed by remember(child.key) { mutableStateOf(false) }
  LaunchedEffect(child.key, child.state, attempt) {
    failed = false
    if (child.state.finished && child.runId.isNullOrBlank()) {
      messages = emptyList()
      return@LaunchedEffect
    }
    while (true) {
      try {
        val history = readTranscript(child.key)
        val writing = history.inFlightRun?.takeUnless { child.state.finished }
        if (writing != null && writing.runId != child.runId) {
          onActiveRun(writing.runId)
          return@LaunchedEffect
        }
        val rows =
          child.runId
            ?.takeIf { it.isNotBlank() }
            ?.let { id -> history.messages.filter { it.runId == id } }
            .orEmpty()
        messages =
          if (writing == null || writing.text.isBlank()) {
            rows
          } else {
            rows + ChatMessage(id = "writing:${writing.runId}", role = "assistant", content = listOf(ChatMessageContent(text = writing.text)), timestampMs = null, runId = writing.runId)
          }
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Exception) {
        // What was already read stays; only a sheet with nothing to show asks for another try.
        failed = messages == null
      }
      if (failed || child.state.finished) break
      delay(WRITING_REFRESH_MS)
    }
  }
  Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 12.dp), horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically) {
    SubagentMark(child.key, 32.dp)
    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
      Text(child.state.label(), style = ClawTheme.type.body, color = if (child.state.failed) ClawTheme.colors.danger else ClawTheme.colors.text)
      SubagentFacts(child, showState = false)
    }
  }
  val shown = messages?.filter { (it.role == "user" || it.role == "assistant") && it.phase != "commentary" && chatMessagePlainText(it.content).isNotBlank() }
  Column(Modifier.fillMaxWidth().padding(vertical = 14.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
    shown?.forEach { message ->
      val user = message.role == "user"
      ChatBubbleContainer(user = user, speaker = if (user) nativeString("Task") else child.name) {
        ChatMarkdown(chatMessagePlainText(message.content), textColor = if (user) ClawTheme.colors.selectedText else ClawTheme.colors.text)
      }
    }
    when {
      failed -> {
        SheetNote(nativeString("Couldn’t load this subagent."))
        ClawTextButton(nativeString("Try again"), { attempt++ })
      }

      shown == null -> {
        ClawLoadingState(nativeString("Loading messages"))
      }

      shown.isEmpty() -> {
        SheetNote(if (child.state.finished) nativeString("No output") else nativeString("No messages yet"))
      }
    }
  }
}

@Composable
private fun SwarmPhases(
  group: ChatSwarmGroup,
  onOpen: (ChatSubagent) -> Unit,
) {
  var openPhase by rememberSaveable(group.groupId) { mutableStateOf(group.phases.firstOrNull { it.count(ChatSwarmDotStatus.Failed) > 0 }?.key) }
  group.narrator?.let { SheetNote(it) }
  val (unfinished, finished) = group.phases.partition { it.count(ChatSwarmDotStatus.Running) + it.count(ChatSwarmDotStatus.Queued) > 0 }
  listOf(nativeString("Unfinished") to unfinished, nativeString("Finished") to finished).filter { it.second.isNotEmpty() }.forEachIndexed { section, (title, phases) ->
    Text(
      title,
      Modifier.padding(start = 12.dp, top = if (section == 0) 8.dp else 20.dp, end = 12.dp, bottom = 6.dp).semantics { heading() },
      style = ClawTheme.type.caption.copy(fontSize = 13.sp, lineHeight = 18.9.sp, fontWeight = FontWeight.SemiBold),
      color = ClawTheme.colors.textMuted,
    )
    ChatTaskCard {
      phases.forEachIndexed { index, phase ->
        if (index > 0) ChatTaskCardDivider()
        val expanded = openPhase == phase.key
        SwarmPhaseRow(phase, expanded) { openPhase = if (expanded) null else phase.key }
        if (expanded) {
          val line = ClawTheme.colors.border
          Column(
            Modifier.padding(start = 24.dp, end = 12.dp, bottom = 8.dp).drawBehind {
              val width = 2.dp.toPx()
              drawRect(line, Offset(if (layoutDirection == LayoutDirection.Rtl) size.width - width else 0f, 0f), Size(width, size.height))
            },
          ) {
            phase.workers.forEach { worker ->
              val child = worker.asSubagent()
              SwarmWorkerRow(child) { onOpen(child) }
            }
          }
        }
      }
    }
  }
}

@Composable
private fun SwarmWorkerRow(
  child: ChatSubagent,
  onClick: () -> Unit,
) {
  Row(
    Modifier
      .fillMaxWidth()
      .clickable(role = Role.Button, onClick = onClick)
      .heightIn(min = ClawTheme.spacing.touchTarget)
      .padding(start = 18.dp, top = 6.dp, bottom = 6.dp),
    horizontalArrangement = Arrangement.spacedBy(12.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    val name =
      buildAnnotatedString {
        withStyle(SpanStyle(fontWeight = FontWeight.Bold)) { append(child.name) }
        append(" · ")
        append(child.state.label())
      }
    Text(name, Modifier.weight(1f), style = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium, lineHeight = 21.sp), color = ClawTheme.colors.text)
    Icon(ImageVector.vectorResource(R.drawable.ic_symbol_chevron_right), contentDescription = null, modifier = Modifier.size(20.dp), tint = ClawTheme.colors.textMuted)
  }
}

@Composable
private fun SwarmPhaseRow(
  phase: ChatSwarmPhase,
  expanded: Boolean,
  onClick: () -> Unit,
) {
  val state = if (expanded) nativeString("Expanded") else nativeString("Collapsed")
  Row(
    Modifier
      .fillMaxWidth()
      .clickable(role = Role.Button, onClick = onClick)
      .semantics(mergeDescendants = true) { stateDescription = state }
      .heightIn(min = 60.dp)
      .padding(horizontal = 14.dp, vertical = 10.dp),
    horizontalArrangement = Arrangement.spacedBy(12.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    when {
      phase.count(ChatSwarmDotStatus.Running) > 0 -> ClawSpinner(contentDescription = null, strokeWidth = 1.5.dp, color = ClawTheme.colors.text)
      phase.count(ChatSwarmDotStatus.Queued) > 0 -> PhaseIcon(R.drawable.ic_symbol_schedule)
      phase.count(ChatSwarmDotStatus.Failed) > 0 -> PhaseIcon(R.drawable.ic_symbol_error_outline, failed = true)
      else -> PhaseIcon(R.drawable.ic_symbol_check)
    }
    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
      Text(phase.title ?: nativeString("Tasks"), style = ClawTheme.type.body)
      Text(phase.summary(), style = ClawTheme.type.caption.copy(fontSize = 13.sp, lineHeight = 18.2.sp, fontWeight = FontWeight.Normal), color = ClawTheme.colors.textMuted)
    }
    Icon(ImageVector.vectorResource(if (expanded) R.drawable.ic_symbol_expand_less else R.drawable.ic_symbol_expand_more), contentDescription = null, modifier = Modifier.size(20.dp), tint = ClawTheme.colors.textMuted)
  }
}

@Composable
private fun PhaseIcon(
  icon: Int,
  failed: Boolean = false,
) {
  Icon(ImageVector.vectorResource(icon), contentDescription = null, modifier = Modifier.size(20.dp), tint = if (failed) ClawTheme.colors.danger else ClawTheme.colors.text)
}

@Composable
private fun SheetNote(text: String) {
  Text(text, Modifier.padding(horizontal = 12.dp, vertical = 8.dp), style = ClawTheme.type.body, color = ClawTheme.colors.textMuted)
}

private fun ChatSwarmPhase.count(status: ChatSwarmDotStatus): Int = workers.count { it.status == status }

private fun ChatSwarmPhase.summary(): String = swarmSummary(count(ChatSwarmDotStatus.Running), count(ChatSwarmDotStatus.Queued), count(ChatSwarmDotStatus.Failed), count(ChatSwarmDotStatus.Done))

private fun ChatSwarmGroup.summary(): String = swarmSummary(running, if (running == 0) phases.sumOf { it.count(ChatSwarmDotStatus.Queued) } else 0, failed, 0)

private fun swarmSummary(
  running: Int,
  queued: Int,
  failed: Int,
  done: Int,
): String =
  listOfNotNull(
    if (running > 0) nativeString("\$count running", running) else null,
    if (queued > 0) nativeString("\$count queued", queued) else null,
    if (failed > 0) nativeString("\$count failed", failed) else null,
    if (done > 0) nativeString("\$count done", done) else null,
  ).joinToString(" · ")

private fun ChatSwarmDot.asSubagent() = ChatSubagent(key, label, status.subagentState(), runId)

private fun ChatSwarmDotStatus.subagentState(): ChatSubagentState =
  when (this) {
    ChatSwarmDotStatus.Running -> ChatSubagentState.Working
    ChatSwarmDotStatus.Queued -> ChatSubagentState.Queued
    ChatSwarmDotStatus.Failed -> ChatSubagentState.Failed
    ChatSwarmDotStatus.Done -> ChatSubagentState.Done
  }
