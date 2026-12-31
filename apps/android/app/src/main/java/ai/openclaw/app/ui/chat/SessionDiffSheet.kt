package ai.openclaw.app.ui.chat

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.SessionDiffFile
import ai.openclaw.app.chat.SessionDiffLine
import ai.openclaw.app.chat.SessionDiffLineKind
import ai.openclaw.app.chat.SessionDiffSnapshot
import ai.openclaw.app.chat.parseSessionDiffPatch
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawLoadingState
import ai.openclaw.app.ui.design.ClawPill
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawReaderSheet
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.onLongClick
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext

// Minified files hold lines that would stall text layout. Copying still takes the whole line.
private const val DISPLAY_LINE_MAX_CHARS = 2_000

internal data class SessionDiffFileView(
  val file: SessionDiffFile,
  val lines: List<SessionDiffLine>,
)

internal sealed interface ChatChanges {
  data object Loading : ChatChanges

  data class Failed(
    val message: String,
  ) : ChatChanges

  /** [notice] says what the source left out or why it has nothing. */
  data class Ready(
    val files: List<SessionDiffFileView>,
    val notice: String? = null,
  ) : ChatChanges
}

internal fun prepareSessionDiffFiles(files: List<SessionDiffFile>): List<SessionDiffFileView> =
  files.map { file ->
    SessionDiffFileView(
      file,
      file.patch
        ?.let(::parseSessionDiffPatch)
        .orEmpty(),
    )
  }

private fun sessionDiffNotice(snapshot: SessionDiffSnapshot): String? =
  when (snapshot.unavailableReason) {
    "not_git" -> nativeString("This conversation’s workspace is not a Git repository.")
    "unknown_session" -> nativeString("This conversation is no longer available. Reopen it and try again.")
    "workspace_stopped" -> nativeString("The workspace is stopped. Showing its saved changes, if available.")
    null -> if (snapshot.truncated) nativeString("Large diff: some files or patches were omitted from this snapshot.") else null
    else -> nativeString("Changes are unavailable for this workspace. Try refreshing.")
  }

/** Uncommitted changes of one chat's workspace. The files stay as they were read until the sheet opens again. */
@Composable
internal fun SessionDiffSheet(
  viewModel: MainViewModel,
  owner: ChatComposerOwner,
  onDismiss: () -> Unit,
  onReference: (String) -> Unit,
  initialPath: String? = null,
) {
  var attempt by remember { mutableIntStateOf(0) }
  var changes by remember(owner) { mutableStateOf<ChatChanges>(ChatChanges.Loading) }
  LaunchedEffect(owner, attempt) {
    val gatewayRevision = viewModel.gatewayCatalogRevision.value
    changes = ChatChanges.Loading
    changes =
      try {
        val gateway = owner.gatewayStableId ?: error(nativeString("Connect to a Gateway to review changes."))
        val snapshot = viewModel.loadSessionDiff(owner.sessionKey, owner.agentId, gateway)
        val files = withContext(Dispatchers.Default) { prepareSessionDiffFiles(snapshot.files) }
        if (viewModel.gatewayCatalogRevision.value == gatewayRevision) {
          ChatChanges.Ready(files, sessionDiffNotice(snapshot))
        } else {
          ChatChanges.Failed(nativeString("The connection changed. Refresh to load a new snapshot."))
        }
      } catch (failure: Exception) {
        currentCoroutineContext().ensureActive()
        ChatChanges.Failed(
          if (failure is CancellationException) {
            nativeString("The connection changed. Refresh to load a new snapshot.")
          } else {
            failure.message ?: nativeString("Couldn’t load changes. Try refreshing.")
          },
        )
      }
  }
  ChatChangesSheet(
    changes = changes,
    source = nativeString("Uncommitted"),
    referenceSource = "Uncommitted",
    initialPath = initialPath,
    onRetry = { attempt++ },
    onDismiss = onDismiss,
    onReference = onReference,
  )
}

@Composable
internal fun ChatChangesSheet(
  changes: ChatChanges,
  source: String,
  referenceSource: String,
  onRetry: () -> Unit,
  onDismiss: () -> Unit,
  onReference: (String) -> Unit,
  initialPath: String? = null,
) {
  ClawReaderSheet(title = nativeString("Changes"), onDismissRequest = onDismiss, onBack = onDismiss) {
    ChatChangesContent(changes, source, referenceSource, onRetry, onReference, initialPath)
  }
}

/** The tool may name a file by its absolute path; the diff always starts at the repository. */
internal fun matchingChangedFile(
  files: List<SessionDiffFileView>,
  path: String?,
): Int {
  if (path == null) return 0
  val exact = files.indexOfFirst { it.file.path == path }
  if (exact >= 0) return exact
  return files.indexOfFirst { path.endsWith("/" + it.file.path) }.coerceAtLeast(0)
}

@Composable
internal fun ColumnScope.ChatChangesContent(
  changes: ChatChanges,
  source: String,
  referenceSource: String,
  onRetry: () -> Unit,
  onReference: (String) -> Unit,
  initialPath: String? = null,
) {
  when (changes) {
    ChatChanges.Loading -> {
      ClawLoadingState(nativeString("Loading changes"), Modifier.weight(1f))
    }

    is ChatChanges.Failed -> {
      ClawEmptyState(
        title = nativeString("Couldn’t load changes"),
        modifier = Modifier.weight(1f),
        body = changes.message,
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
        status = ClawStatus.Danger,
        action = { ClawSecondaryButton(nativeString("Try again"), onRetry) },
      )
    }

    is ChatChanges.Ready -> {
      if (changes.files.isEmpty()) {
        ClawEmptyState(title = nativeString("No changes"), modifier = Modifier.weight(1f), body = changes.notice)
      } else {
        ChatChangedFiles(changes, source, referenceSource, onReference, initialPath)
      }
    }
  }
}

@Composable
private fun ColumnScope.ChatChangedFiles(
  changes: ChatChanges.Ready,
  source: String,
  referenceSource: String,
  onReference: (String) -> Unit,
  initialPath: String?,
) {
  val files = changes.files
  var fileIndex by rememberSaveable(files.size) { mutableIntStateOf(matchingChangedFile(files, initialPath)) }
  val view = files[fileIndex.coerceIn(files.indices)]
  var showNumbers by rememberSaveable { mutableStateOf(false) }
  var selection by remember(view) { mutableStateOf<SessionDiffSelection?>(null) }
  val listState = rememberLazyListState()
  val haptic = LocalHapticFeedback.current
  val context = LocalContext.current
  LaunchedEffect(view) { listState.scrollToItem(0) }

  LazyColumn(Modifier.fillMaxWidth().weight(1f), state = listState, contentPadding = PaddingValues(bottom = 12.dp)) {
    item(key = "files") { ChatChangedFilePicker(files, fileIndex) { fileIndex = it } }
    item(key = "heading") {
      ChatChangesHeading("$source · +${view.file.additions} −${view.file.deletions}", showNumbers) { showNumbers = !showNumbers }
    }
    changes.notice?.let { item(key = "notice") { ChatChangesNotice(it) } }
    if (view.file.binary || view.lines.isEmpty()) {
      item(key = "no-text") { ChatChangesNotice(if (view.file.binary) nativeString("Binary file changed") else nativeString("No text patch available")) }
    }
    itemsIndexed(view.lines, key = { index, _ -> "${view.file.path}:$index" }, contentType = { _, _ -> "line" }) { index, line ->
      if (index == 0 && line.kind == SessionDiffLineKind.Hunk) return@itemsIndexed
      ChatChangedLine(
        line = line,
        showNumber = showNumbers,
        before = selection?.before ?: (line.kind == SessionDiffLineKind.Deletion),
        isSelected = selection?.contains(index) == true,
        first = index == 0 || (index == 1 && view.lines[0].kind == SessionDiffLineKind.Hunk),
        last = index == view.lines.lastIndex,
        onSelect = { selection = selection?.select(index) ?: SessionDiffSelection.start(view, index) },
        onStart = {
          SessionDiffSelection.start(view, index)?.let {
            haptic.performHapticFeedback(HapticFeedbackType.LongPress)
            selection = it
          }
        },
      )
    }
    if (view.file.truncated) item(key = "truncated") { ChatChangesNotice(nativeString("This file’s patch was truncated.")) }
  }
  ChatChangesActions(
    selection = selection,
    canCopyPatch = view.file.patch != null,
    canSelect = view.lines.any { it.oldLine != null || it.newLine != null },
    onClear = { selection = null },
    onCopy = { copyChatText(context, selection?.text ?: view.file.patch.orEmpty()) },
    onQuote = { selection?.let { onReference(it.chatReference(referenceSource)) } },
    onStart = {
      val start = view.lines.indexOfFirst { it.kind == SessionDiffLineKind.Addition }.takeIf { it >= 0 } ?: view.lines.indexOfFirst { it.oldLine != null || it.newLine != null }
      selection = SessionDiffSelection.start(view, start)
    },
  )
}

@Composable
private fun ChatChangedFilePicker(
  files: List<SessionDiffFileView>,
  current: Int,
  onSelect: (Int) -> Unit,
) {
  val state = rememberLazyListState(initialFirstVisibleItemIndex = current)
  val names = remember(files) { files.map { it.file.path.substringAfterLast('/') } }
  val repeated =
    remember(names) {
      names
        .groupingBy { it }
        .eachCount()
        .filterValues { it > 1 }
        .keys
    }
  LaunchedEffect(current) { state.animateScrollToItem(current) }
  LazyRow(Modifier.fillMaxWidth(), state = state, contentPadding = PaddingValues(horizontal = 20.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
    itemsIndexed(files, key = { _, view -> view.file.path }) { index, view ->
      val parts = view.file.path.split('/')
      val label = nativeString("\${path}, file \${position} of \${count}", view.file.path, index + 1, files.size)
      ClawPill(
        text = if (names[index] in repeated) parts.takeLast(2).joinToString("/") else names[index],
        modifier = Modifier.semantics { contentDescription = label },
        selected = index == current,
        onClick = { onSelect(index) },
      )
    }
  }
}

@Composable
private fun ChatChangesHeading(
  summary: String,
  showNumbers: Boolean,
  onToggleNumbers: () -> Unit,
) {
  val state = if (showNumbers) nativeString("Line numbers shown") else nativeString("Line numbers hidden")
  Row(
    Modifier.fillMaxWidth().padding(start = 24.dp, top = 8.dp, end = 12.dp).heightIn(min = 48.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(6.dp),
  ) {
    Text(summary, Modifier.weight(1f), style = ClawTheme.type.label.copy(fontWeight = FontWeight.Normal), color = ClawTheme.colors.textMuted)
    ClawPlainIconButton(
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_format_list_numbered),
      contentDescription = if (showNumbers) nativeString("Hide line numbers") else nativeString("Show line numbers"),
      onClick = onToggleNumbers,
      modifier = Modifier.background(if (showNumbers) ClawTheme.colors.accentSoft else Color.Transparent, CircleShape).semantics { stateDescription = state },
      tint = if (showNumbers) ClawTheme.colors.selectedAccent else ClawTheme.colors.text,
    )
  }
}

@Composable
private fun ChatChangesNotice(message: String) {
  Text(message, Modifier.fillMaxWidth().padding(horizontal = 24.dp, vertical = 8.dp), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
}

@Composable
private fun ChatChangedLine(
  line: SessionDiffLine,
  showNumber: Boolean,
  before: Boolean,
  isSelected: Boolean,
  first: Boolean,
  last: Boolean,
  onSelect: () -> Unit,
  onStart: () -> Unit,
) {
  val colors = ClawTheme.colors
  val number = (if (before) line.oldLine else line.newLine) ?: line.newLine ?: line.oldLine
  val selectable = number != null
  val (ink, fill) =
    when {
      isSelected -> colors.selectedText to colors.accentSoft
      line.kind == SessionDiffLineKind.Addition -> colors.success to colors.successSoft
      line.kind == SessionDiffLineKind.Deletion -> colors.danger to colors.dangerSoft
      line.kind == SessionDiffLineKind.Context -> colors.text to Color.Transparent
      else -> colors.textMuted to Color.Transparent
    }
  val sign =
    when (line.kind) {
      SessionDiffLineKind.Addition -> "+"
      SessionDiffLineKind.Deletion -> "-"
      else -> " "
    }
  val corner = 16.dp
  val shape = RoundedCornerShape(if (first) corner else 0.dp, if (first) corner else 0.dp, if (last) corner else 0.dp, if (last) corner else 0.dp)
  val text = remember(line) { line.text.replace("\t", "    ").let { if (it.length > DISPLAY_LINE_MAX_CHARS) it.take(DISPLAY_LINE_MAX_CHARS) + "…" else it } }
  val description =
    when {
      number == null -> text
      line.kind == SessionDiffLineKind.Deletion || (before && line.oldLine != null) -> nativeString("Before, line \${number}: \${text}", number, text)
      else -> nativeString("After, line \${number}: \${text}", number, text)
    }
  val selectLabel = nativeString("Select lines")
  val style = ClawTheme.type.mono.copy(fontWeight = FontWeight.Medium, lineHeight = 21.sp)
  Row(
    Modifier
      .fillMaxWidth()
      .padding(horizontal = 12.dp)
      .clip(shape)
      .background(colors.surface)
      .background(fill)
      .drawWithContent {
        drawContent()
        if (isSelected) {
          val bar = 3.dp.toPx()
          drawRect(colors.accent, Offset(if (layoutDirection == LayoutDirection.Ltr) 0f else size.width - bar, 0f), Size(bar, size.height))
        }
      }.then(if (selectable) Modifier.combinedClickable(onLongClick = onStart, onClick = onSelect) else Modifier)
      .clearAndSetSemantics {
        contentDescription = description
        if (selectable) {
          selected = isSelected
          onClick(selectLabel) {
            onSelect()
            true
          }
          onLongClick(selectLabel) {
            onStart()
            true
          }
        }
      }.heightIn(min = if (line.kind == SessionDiffLineKind.Hunk) 36.dp else 48.dp)
      .padding(horizontal = 14.dp, vertical = if (line.kind == SessionDiffLineKind.Hunk) 6.dp else 10.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(10.dp),
  ) {
    if (showNumber) {
      Text(number?.toString().orEmpty(), Modifier.widthIn(min = 24.dp), style = style.copy(fontSize = 12.sp), color = if (isSelected) colors.selectedTextMuted else colors.textMuted, textAlign = TextAlign.End)
    }
    Text(sign, style = style, color = ink)
    Text(text, Modifier.weight(1f), style = style, color = ink)
    if (isSelected) Icon(ImageVector.vectorResource(R.drawable.ic_symbol_check), contentDescription = null, modifier = Modifier.size(16.dp), tint = ink)
  }
}

@Composable
private fun ChatChangesActions(
  selection: SessionDiffSelection?,
  canCopyPatch: Boolean,
  canSelect: Boolean,
  onClear: () -> Unit,
  onCopy: () -> Unit,
  onQuote: () -> Unit,
  onStart: () -> Unit,
) {
  FlowRow(
    Modifier.fillMaxWidth().padding(start = 12.dp, top = 4.dp, end = 12.dp, bottom = 8.dp),
    horizontalArrangement = Arrangement.spacedBy(4.dp, Alignment.End),
    verticalArrangement = Arrangement.spacedBy(4.dp),
  ) {
    if (selection == null) {
      ClawTextButton(nativeString("Copy patch"), onCopy, enabled = canCopyPatch)
      ClawSecondaryButton(nativeString("Select lines"), onStart, enabled = canSelect)
    } else {
      Row(Modifier.fillMaxWidth().padding(start = 12.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(chatChangesRange(selection), Modifier.weight(1f), style = ClawTheme.type.label.copy(fontWeight = FontWeight.Normal), color = ClawTheme.colors.textMuted)
        ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_close), nativeString("Clear selection"), onClear)
      }
      ClawTextButton(nativeString("Copy lines"), onCopy)
      ClawSecondaryButton(nativeString("Quote lines"), onQuote, icon = ImageVector.vectorResource(R.drawable.ic_symbol_reply))
    }
  }
}

private fun chatChangesRange(selection: SessionDiffSelection): String {
  val first = selection.firstLine
  val last = selection.lastLine
  return when {
    selection.before && first == last -> nativeString("Before · Line \${line}", first)
    selection.before -> nativeString("Before · Lines \${first}–\${last}", first, last)
    first == last -> nativeString("After · Line \${line}", first)
    else -> nativeString("After · Lines \${first}–\${last}", first, last)
  }
}
