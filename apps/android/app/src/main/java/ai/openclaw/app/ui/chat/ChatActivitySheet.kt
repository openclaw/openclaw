package ai.openclaw.app.ui.chat

import ai.openclaw.app.NodeApp
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.AppModalBottomSheet
import ai.openclaw.app.ui.design.ClawFooter
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawSectionLabel
import ai.openclaw.app.ui.design.ClawSheetHandle
import ai.openclaw.app.ui.design.ClawSheetHeader
import ai.openclaw.app.ui.design.ClawTheme
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/**
 * Shows the steps behind [openStep] and keeps following them while they run, are saved to history,
 * or fold into a finished summary. The last known steps stay readable during a history refresh.
 */
@Composable
internal fun ChatActivityHost(
  openStep: String?,
  items: List<ChatTimelineItem>,
  waitingForApproval: Boolean,
  onReviewChanges: ((path: String?) -> Unit)?,
  onDismiss: () -> Unit,
) {
  val key = openStep ?: return
  val source =
    remember(items, key, waitingForApproval) {
      items.firstNotNullOfOrNull { item ->
        item.activitySteps(waitingForApproval).takeIf { steps -> steps.any { it.key == key } }?.let { item to it }
      }
    }
  var known by remember(key) { mutableStateOf(emptyList<ChatActivityStep>()) }
  SideEffect { source?.let { known = it.second } }
  val steps = source?.second ?: known
  if (steps.isEmpty()) return
  ChatActivitySheet(steps, key, live = (source?.first as? ChatTimelineItem.ToolActivity)?.live == true, onReviewChanges, onDismiss)
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ChatActivitySheet(
  steps: List<ChatActivityStep>,
  openStep: String,
  live: Boolean,
  onReviewChanges: ((path: String?) -> Unit)?,
  onDismiss: () -> Unit,
) {
  var selectedKey by rememberSaveable { mutableStateOf<String?>(null) }
  val selected = steps.firstOrNull { it.key == selectedKey } as? ChatActivityStep.Tool
  val noteIndex = steps.indexOfFirst { it is ChatActivityStep.Note && it.key == openStep }
  val countRows = if (steps.any { it is ChatActivityStep.Tool }) 1 else 0
  val list = rememberLazyListState(initialFirstVisibleItemIndex = if (noteIndex > 0) noteIndex + countRows else 0)
  AppModalBottomSheet(
    onDismissRequest = onDismiss,
    sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
    containerColor = ClawTheme.colors.surfaceRaised,
    contentColor = ClawTheme.colors.text,
    shape = RoundedCornerShape(topStart = ClawTheme.radii.sheet, topEnd = ClawTheme.radii.sheet),
    dragHandle = { if (selected == null) ClawSheetHandle() else DetailHandle() },
  ) {
    BackHandler(enabled = selected != null) { selectedKey = null }
    if (selected == null) {
      ClawSheetHeader(nativeString("Activity"), onClose = onDismiss)
      StepList(steps, live, list) { selectedKey = it }
    } else {
      StepDetail(selected, onReviewChanges, onBack = { selectedKey = null }, onClose = onDismiss)
    }
  }
}

@Composable
private fun ColumnScope.StepList(
  steps: List<ChatActivityStep>,
  live: Boolean,
  list: androidx.compose.foundation.lazy.LazyListState,
  onOpen: (String) -> Unit,
) {
  // A live sheet follows new steps until the reader scrolls back, and resumes at the end.
  var following by rememberSaveable { mutableStateOf(live) }
  LaunchedEffect(list) {
    snapshotFlow { list.isScrollInProgress to list.canScrollForward }.collect { (scrolling, hasMore) -> if (scrolling) following = !hasMore }
  }
  LaunchedEffect(steps.size, live) { if (live && following) list.scrollToItem(steps.lastIndex + if (steps.any { it is ChatActivityStep.Tool }) 1 else 0) }
  LazyColumn(
    modifier = Modifier.fillMaxWidth().weight(1f, fill = false),
    state = list,
    contentPadding = PaddingValues(start = 8.dp, end = 8.dp, bottom = 12.dp),
  ) {
    val count = steps.count { it is ChatActivityStep.Tool }
    if (count > 0) {
      item(key = "count") {
        Text(
          if (count == 1) nativeString("1 step") else nativeString("\$count steps", count),
          Modifier.padding(horizontal = 16.dp, vertical = 7.dp),
          style = ClawTheme.type.label.copy(fontWeight = FontWeight.Normal),
          color = ClawTheme.colors.textMuted,
        )
      }
    }
    itemsIndexed(steps, key = { index, step -> "$index:${step.key}" }) { index, step ->
      when (step) {
        is ChatActivityStep.Tool -> StepRow(step, connected = index < steps.lastIndex) { onOpen(step.key) }
        is ChatActivityStep.Note -> SelectionContainer { Text(step.text, Modifier.padding(start = 56.dp, top = 10.dp, end = 16.dp, bottom = 12.dp), style = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium), color = ClawTheme.colors.textMuted) }
      }
    }
  }
}

@Composable
private fun StepRow(
  step: ChatActivityStep.Tool,
  connected: Boolean,
  onClick: () -> Unit,
) {
  val line = ClawTheme.colors.border
  // Large text pushes the first line down; the icon and its connector follow it.
  val shift = if (LocalDensity.current.fontScale >= 1.6f) 12.dp else 0.dp
  Row(
    modifier =
      Modifier
        .fillMaxWidth()
        .drawBehind {
          if (!connected) return@drawBehind
          val inset = 28.dp.toPx()
          val x = if (layoutDirection == LayoutDirection.Ltr) inset else size.width - inset
          drawLine(line, Offset(x, (40.dp + shift).toPx()), Offset(x, size.height + (8.dp + shift).toPx()), strokeWidth = 1.dp.toPx())
        }.clip(RoundedCornerShape(ClawTheme.radii.card))
        .clickable(role = Role.Button, onClick = onClick)
        .heightIn(min = 69.dp)
        .padding(horizontal = 16.dp, vertical = 12.dp),
    horizontalArrangement = Arrangement.spacedBy(16.dp),
  ) {
    Box(Modifier.width(24.dp).padding(top = 2.dp + shift), contentAlignment = Alignment.TopCenter) {
      Icon(stepIcon(step), contentDescription = null, modifier = Modifier.size(ClawTheme.spacing.rowIcon), tint = ClawTheme.colors.textMuted)
    }
    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
      Text(step.title(), style = ClawTheme.type.body, color = ClawTheme.colors.text, maxLines = 3, overflow = TextOverflow.Ellipsis)
      step.status()?.let { Text(it, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted) }
    }
    step.liveDiff?.let { DiffStatChips(it) }
    if (step.activity.hasFailedOutcome || step.activity.activity?.status == "blocked") {
      Icon(ImageVector.vectorResource(R.drawable.ic_symbol_error_outline), contentDescription = null, modifier = Modifier.padding(top = 2.dp).size(20.dp), tint = ClawTheme.colors.danger)
    }
  }
}

@Composable
private fun DetailHandle() {
  Box(Modifier.fillMaxWidth().height(42.dp), contentAlignment = Alignment.TopCenter) {
    Box(Modifier.padding(top = 22.dp).size(width = 32.dp, height = 4.dp).background(ClawTheme.colors.textMuted.copy(alpha = 0.58f), RoundedCornerShape(8.dp)))
  }
}

@Composable
private fun ColumnScope.StepDetail(
  step: ChatActivityStep.Tool,
  onReviewChanges: ((path: String?) -> Unit)?,
  onBack: () -> Unit,
  onClose: () -> Unit,
) {
  val context = LocalContext.current
  val kind = completedToolKind(step.activity.name)
  val subject =
    when (kind) {
      CompletedToolKind.Command -> completedCommandText(step.activity, singleLine = false)
      CompletedToolKind.Read, CompletedToolKind.Edit, CompletedToolKind.Write -> step.activity.toolPath()
      else -> null
    }
  val name = if (kind == CompletedToolKind.Command) subject else subject?.substringAfterLast('/')
  val changesFiles = kind == CompletedToolKind.Command || kind == CompletedToolKind.Edit || kind == CompletedToolKind.Write
  val windowHeight = LocalWindowInfo.current.containerSize.height
  val minimumHeight = with(LocalDensity.current) { windowHeight.toDp() } * 0.68f - 42.dp
  Column(Modifier.fillMaxWidth().weight(1f, fill = false).heightIn(min = minimumHeight), verticalArrangement = Arrangement.SpaceBetween) {
    Column(Modifier.weight(1f, fill = false)) {
      Row(
        Modifier.fillMaxWidth().heightIn(min = 52.dp).padding(horizontal = 8.dp, vertical = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
      ) {
        ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_arrow_back), nativeString("Back"), onBack)
        Text(
          detailTitle(kind),
          Modifier.weight(1f).padding(horizontal = 8.dp).semantics { heading() },
          style = ClawTheme.type.title.copy(fontSize = 18.sp, lineHeight = 23.4.sp),
          maxLines = 2,
          overflow = TextOverflow.Ellipsis,
        )
        ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_close), nativeString("Close"), onClose)
      }
      Column(
        Modifier
          .fillMaxWidth()
          .weight(1f, fill = false)
          .verticalScroll(rememberScrollState())
          .padding(start = 8.dp, end = 8.dp, bottom = 12.dp),
      ) {
        ClawRow(
          title = name ?: step.title(),
          detail = step.status() ?: if (step.running) nativeString("Running") else null,
          icon = stepIcon(step),
          horizontalPadding = 16.dp,
          trailing = subject?.let { { Icon(ImageVector.vectorResource(R.drawable.ic_symbol_content_copy), contentDescription = nativeString("Copy"), modifier = Modifier.size(18.dp), tint = ClawTheme.colors.textMuted) } },
          onClick = subject?.let { { copyChatText(context, it) } },
        )
        if (!step.running && step.settled) {
          ClawSectionLabel(nativeString("Output"), Modifier.padding(start = 12.dp, top = 20.dp, end = 12.dp, bottom = 6.dp))
          SelectionContainer {
            Text(
              step.activity.result?.takeIf(String::isNotBlank) ?: nativeString("No output"),
              Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
              style = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium),
              color = ClawTheme.colors.text,
            )
          }
          if (step.activity.catalogTruncated) {
            Text(nativeString("Output truncated"), Modifier.padding(horizontal = 16.dp), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
          }
        }
      }
    }
    if (changesFiles && onReviewChanges != null) {
      ClawFooter {
        ClawSecondaryButton(
          nativeString("Review changes"),
          onClick = { onReviewChanges(step.activity.toolPath()) },
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_difference),
        )
      }
    }
  }
}

private fun detailTitle(kind: CompletedToolKind): String =
  when (kind) {
    CompletedToolKind.Command -> nativeString("Command")
    CompletedToolKind.Read -> nativeString("Read file")
    CompletedToolKind.Edit -> nativeString("Edit file")
    CompletedToolKind.Write -> nativeString("Write file")
    CompletedToolKind.Search -> nativeString("Search")
    CompletedToolKind.Fetch -> nativeString("Web page")
    CompletedToolKind.Progress -> nativeString("Progress")
    CompletedToolKind.Other -> nativeString("Step details")
  }

@Composable
private fun stepIcon(step: ChatActivityStep.Tool): ImageVector {
  val kind = completedToolKind(step.activity.name)
  val drawable =
    when (kind) {
      CompletedToolKind.Command -> R.drawable.ic_symbol_terminal
      CompletedToolKind.Read -> R.drawable.ic_symbol_description
      CompletedToolKind.Edit -> R.drawable.ic_symbol_edit
      CompletedToolKind.Write -> R.drawable.ic_symbol_edit_note
      CompletedToolKind.Search -> R.drawable.ic_symbol_search
      CompletedToolKind.Fetch -> R.drawable.ic_symbol_language
      CompletedToolKind.Progress -> R.drawable.ic_symbol_checklist
      CompletedToolKind.Other -> null
    }
  if (drawable != null) return ImageVector.vectorResource(drawable)
  val context = LocalContext.current
  return remember(context, step.activity.name) { (context.applicationContext as NodeApp).toolDisplayConfig.iconForTool(step.activity.name, kind) }
}
