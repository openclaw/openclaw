package ai.openclaw.app.ui.chat

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatPullRequest
import ai.openclaw.app.chat.ChatPullRequestCheck
import ai.openclaw.app.chat.ChatPullRequestReader
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.AppDropdownMenu
import ai.openclaw.app.ui.design.ClawAgentAvatar
import ai.openclaw.app.ui.design.ClawPersonMark
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSectionLabel
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawSpinner
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.TABULAR_TEXT_FEATURES
import ai.openclaw.app.ui.design.agentAvatarSource
import android.content.Intent
import android.text.format.DateUtils
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import java.time.Instant

private val pullRequestJson = Json { ignoreUnknownKeys = true }

internal fun hiddenPullRequestId(
  owner: ChatComposerOwner,
  pullRequest: ChatPullRequest,
): String = listOf(owner.gatewayStableId.orEmpty(), owner.agentId, owner.sessionKey, pullRequest.reference.lowercase()).joinToString("|")

internal fun ChatPullRequest.stateLabel(): String =
  when (state) {
    "draft" -> nativeString("Draft")
    "merged" -> nativeString("Merged")
    "closed" -> nativeString("Closed")
    "" -> nativeString("Pull request")
    else -> nativeString("Open")
  }

private fun ChatPullRequest.stateIcon(): Int = if (state == "draft") R.drawable.ic_symbol_pr_draft else R.drawable.ic_symbol_merge

@Composable
private fun checkColor(state: String?): Color =
  when (state) {
    "failing", "failure" -> ClawTheme.colors.danger
    "passing", "success" -> ClawTheme.colors.success
    "neutral" -> ClawTheme.colors.textMuted
    else -> ClawTheme.colors.warning
  }

private fun ChatPullRequest.checksLabel(): String? =
  when (checks?.state) {
    "failing" -> nativeString("checks failed")
    "pending" -> nativeString("checks running")
    "passing" -> nativeString("checks passed")
    else -> null
  }

/** Lines added and removed, in the same two colors everywhere. */
@Composable
internal fun ChatLineCounts(
  additions: Int,
  deletions: Int,
  large: Boolean = false,
) {
  val style = ClawTheme.type.caption.copy(fontSize = if (large) 14.sp else 13.sp, lineHeight = if (large) 21.sp else 19.5.sp, fontWeight = FontWeight.Medium, fontFeatureSettings = TABULAR_TEXT_FEATURES)
  val label = nativeString("\${added} lines added, \${removed} lines removed", additions, deletions)
  Text(
    buildAnnotatedString {
      withStyle(SpanStyle(color = ClawTheme.colors.success)) { append("+$additions") }
      append("  ")
      withStyle(SpanStyle(color = if (large) ClawTheme.colors.textMuted else ClawTheme.colors.danger)) { append("−$deletions") }
    },
    Modifier.semantics { contentDescription = label },
    style = style,
  )
}

/** One linked pull request above the message field. */
@Composable
internal fun ChatPullRequestPill(
  pullRequest: ChatPullRequest,
  onOpen: () -> Unit,
  onOptions: () -> Unit,
) {
  val description = listOfNotNull(pullRequest.reference, pullRequest.title.takeIf(String::isNotBlank), pullRequest.stateLabel(), pullRequest.checksLabel()).joinToString(", ")
  ChatActivityPill(onClick = onOpen, contentDescription = description, onLongClick = onOptions, onLongClickLabel = nativeString("Pull request options")) {
    Icon(ImageVector.vectorResource(pullRequest.stateIcon()), contentDescription = null, modifier = Modifier.size(17.dp), tint = ClawTheme.colors.text)
    ChatActivityPillLabel("#${pullRequest.number}")
    pullRequest.checks?.let { Box(Modifier.size(7.dp).background(checkColor(it.state), CircleShape)) }
  }
}

/** The pull request on Chat info. */
@Composable
internal fun ChatPullRequestRow(
  pullRequest: ChatPullRequest,
  onOpen: () -> Unit,
) {
  val additions = pullRequest.additions
  val deletions = pullRequest.deletions
  ClawRow(
    title = pullRequest.title.ifBlank { pullRequest.reference },
    detail = "${pullRequest.stateLabel()} · #${pullRequest.number}",
    icon = ImageVector.vectorResource(R.drawable.ic_symbol_merge),
    trailing = if (additions != null && deletions != null) ({ ChatLineCounts(additions, deletions, large = true) }) else null,
    onClick = onOpen,
  )
}

private sealed interface ChecksState {
  data object Loading : ChecksState

  data object Failed : ChecksState

  data class Loaded(
    val items: List<ChatPullRequestCheck>,
  ) : ChecksState
}

@Composable
internal fun ChatPullRequestSheet(
  viewModel: MainViewModel,
  owner: ChatComposerOwner,
  pullRequest: ChatPullRequest,
  hidden: Boolean,
  onSetHidden: (Boolean) -> Unit,
  onReference: (String) -> Unit,
  onDismiss: () -> Unit,
  startWithOptions: Boolean = false,
) {
  val connection by viewModel.gatewayConnectionDisplay.collectAsState()
  var attempt by remember { mutableIntStateOf(0) }
  var createdAt by remember(pullRequest.url) { mutableStateOf<String?>(null) }
  var checks by remember(pullRequest.url) { mutableStateOf<ChecksState?>(null) }
  var showFiles by remember { mutableStateOf(false) }
  var showShare by remember { mutableStateOf(false) }

  fun reader() = viewModel.chatRequestLease(owner)?.let { ChatPullRequestReader(it, pullRequestJson, owner.sessionKey) }?.takeIf { it.isAvailable }
  LaunchedEffect(pullRequest.url, connection.isConnected) {
    if (connection.isConnected && createdAt == null) createdAt = reader()?.let { quietly { it.createdAt(pullRequest.url) } }
  }
  // Checks load apart from the rest, so a slow or failed read repeats alone.
  LaunchedEffect(pullRequest.url, pullRequest.checks, connection.isConnected, attempt) {
    if (!connection.isConnected) return@LaunchedEffect
    val source = reader() ?: return@LaunchedEffect
    if (checks !is ChecksState.Loaded) checks = ChecksState.Loading
    checks = quietly { source.checks(pullRequest.url) }?.let(ChecksState::Loaded) ?: if (checks is ChecksState.Loaded) checks else ChecksState.Failed
  }

  when {
    showFiles -> {
      ChatPullRequestFilesSheet({ reader() }, pullRequest, onBack = { showFiles = false }, onReference = onReference)
    }

    showShare -> {
      ChatPullRequestShareSheet(
        pullRequest = pullRequest,
        onAddToDraft = { onReference(pullRequest.url) },
        onBack = { showShare = false },
        onDismiss = onDismiss,
      )
    }

    else -> {
      ChatPullRequestDetails(
        pullRequest = pullRequest,
        createdAt = createdAt,
        checks = checks,
        hidden = hidden,
        startWithOptions = startWithOptions,
        author = { ChatPullRequestAuthorLine(viewModel, owner, pullRequest) },
        onOpenFiles = { showFiles = true },
        onRetryChecks = { attempt++ },
        onShare = { showShare = true },
        onSetHidden = onSetHidden,
        onDismiss = onDismiss,
      )
    }
  }
}

private suspend fun <T> quietly(block: suspend () -> T): T? =
  try {
    block()
  } catch (failure: Exception) {
    currentCoroutineContext().ensureActive()
    if (failure is CancellationException) throw failure
    null
  }

@Composable
private fun ChatPullRequestAuthorLine(
  viewModel: MainViewModel,
  owner: ChatComposerOwner,
  pullRequest: ChatPullRequest,
) {
  val agents by viewModel.gatewayAgents.collectAsState()
  val login = pullRequest.author?.login?.takeIf(String::isNotBlank)
  val agent = agents.firstOrNull { it.id == owner.agentId }
  // Without a GitHub author, the agent that linked it is who the reader knows.
  val name = login ?: agent?.name ?: owner.agentId
  if (login == null) {
    ClawAgentAvatar(source = agent?.let(::agentAvatarSource), size = 24.dp) { ClawPersonMark(name, 24.dp) }
  } else {
    ClawPersonMark(name, 24.dp)
  }
  Text(name, style = ClawTheme.type.label.copy(lineHeight = 21.sp), color = ClawTheme.colors.text)
}

@Composable
private fun ChatPullRequestDetails(
  pullRequest: ChatPullRequest,
  createdAt: String?,
  checks: ChecksState?,
  hidden: Boolean,
  startWithOptions: Boolean,
  author: @Composable () -> Unit,
  onOpenFiles: () -> Unit,
  onRetryChecks: () -> Unit,
  onShare: () -> Unit,
  onSetHidden: (Boolean) -> Unit,
  onDismiss: () -> Unit,
) {
  val uriHandler = LocalUriHandler.current
  val context = LocalContext.current
  var options by remember { mutableStateOf(startWithOptions) }
  val open = { runCatching { uriHandler.openUri(pullRequest.url) }.let {} }
  ChatTaskSheet(
    title = nativeString("Pull request"),
    onDismissRequest = onDismiss,
    leadingAction = {
      Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Surface(
          onClick = open,
          modifier = Modifier.weight(1f).heightIn(min = 48.dp),
          shape = RoundedCornerShape(ClawTheme.radii.button),
          color = ClawTheme.colors.surface,
          contentColor = ClawTheme.colors.selectedText,
        ) {
          Box(
            Modifier.border(1.dp, ClawTheme.colors.hairline, RoundedCornerShape(ClawTheme.radii.button)).padding(horizontal = 20.dp, vertical = 8.dp),
            contentAlignment = Alignment.Center,
          ) { Text(nativeString("Open on GitHub"), style = ClawTheme.type.label) }
        }
        Box {
          ChatTaskSheetIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_more_horiz), nativeString("Pull request options"), { options = true })
          AppDropdownMenu(expanded = options, onDismissRequest = { options = false }) {
            ChatPullRequestOption(R.drawable.ic_symbol_open_in_new, nativeString("Open on GitHub")) {
              options = false
              open()
            }
            ChatPullRequestOption(R.drawable.ic_symbol_share, nativeString("Share link")) {
              options = false
              onShare()
            }
            ChatPullRequestOption(
              if (hidden) R.drawable.ic_symbol_visibility else R.drawable.ic_symbol_visibility_off,
              if (hidden) nativeString("Show in chat") else nativeString("Hide in chat"),
            ) {
              options = false
              onSetHidden(!hidden)
              onDismiss()
            }
          }
        }
      }
    },
  ) {
    Column(Modifier.fillMaxWidth().padding(start = 4.dp, top = 2.dp, end = 4.dp, bottom = 6.dp)) {
      val meta = ClawTheme.type.caption.copy(fontWeight = FontWeight.Medium, lineHeight = 19.5.sp)
      Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(
          Modifier.background(ClawTheme.colors.text.copy(alpha = 0.07f), CircleShape).padding(start = 7.dp, top = 4.dp, end = 9.dp, bottom = 4.dp),
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
          Icon(ImageVector.vectorResource(pullRequest.stateIcon()), contentDescription = null, modifier = Modifier.size(13.dp), tint = ClawTheme.colors.textMuted)
          Text(pullRequest.stateLabel(), style = meta.copy(fontWeight = FontWeight.SemiBold), color = ClawTheme.colors.textMuted)
        }
        Row(Modifier.weight(1f).semantics(mergeDescendants = true) {}) {
          Text(pullRequest.repository, Modifier.weight(1f, fill = false), style = meta, color = ClawTheme.colors.textMuted, maxLines = 1, overflow = TextOverflow.Ellipsis)
          Text(pullRequest.numberLabel, Modifier.padding(start = 4.dp), style = meta, color = ClawTheme.colors.textMuted, maxLines = 1)
        }
        createdAt?.let { runCatching { Instant.parse(it).toEpochMilli() }.getOrNull() }?.let {
          Text(
            DateUtils.formatDateTime(context, it, DateUtils.FORMAT_SHOW_DATE or DateUtils.FORMAT_ABBREV_MONTH),
            style = ClawTheme.type.label.copy(fontWeight = FontWeight.Normal),
            color = ClawTheme.colors.textMuted,
          )
        }
      }
      Text(
        pullRequest.title.ifBlank { pullRequest.reference },
        Modifier.padding(top = 14.dp, bottom = 4.dp).semantics { heading() },
        style = ClawTheme.type.title.copy(fontWeight = FontWeight.Bold, lineHeight = 26.sp, letterSpacing = (-0.42).sp),
        color = ClawTheme.colors.text,
      )
      FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, itemVerticalAlignment = Alignment.CenterVertically) {
        Row(Modifier.heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) { author() }
        pullRequest.changedFiles?.takeIf { it > 0 }?.let { count ->
          val review = nativeString("Review \${count} changed files", count)
          Row(
            Modifier.clip(CircleShape).clickable(role = Role.Button, onClickLabel = review, onClick = onOpenFiles).heightIn(min = 48.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
          ) {
            Text(if (count == 1) nativeString("1 file") else nativeString("\${count} files", count), style = meta, color = ClawTheme.colors.textMuted)
            if (pullRequest.additions != null && pullRequest.deletions != null) ChatLineCounts(pullRequest.additions, pullRequest.deletions)
            Icon(ImageVector.vectorResource(R.drawable.ic_symbol_chevron_right), contentDescription = null, modifier = Modifier.size(18.dp), tint = ClawTheme.colors.textMuted)
          }
        }
      }
      if (pullRequest.branch.isNotBlank()) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
          Icon(ImageVector.vectorResource(R.drawable.ic_symbol_fork_right), contentDescription = null, modifier = Modifier.size(17.dp), tint = ClawTheme.colors.textMuted)
          Text(pullRequest.branch, style = meta.copy(fontFamily = FontFamily.Monospace), color = ClawTheme.colors.textMuted)
        }
      }
    }
    ChatPullRequestChecksCard(checks, onRetryChecks)
  }
}

@Composable
private fun ChatPullRequestOption(
  icon: Int,
  label: String,
  onClick: () -> Unit,
) {
  DropdownMenuItem(
    text = { Text(label, style = ClawTheme.type.body) },
    leadingIcon = { Icon(ImageVector.vectorResource(icon), contentDescription = null, modifier = Modifier.size(22.dp), tint = ClawTheme.colors.textMuted) },
    onClick = onClick,
  )
}

@Composable
private fun ChatPullRequestChecksCard(
  checks: ChecksState?,
  onRetry: () -> Unit,
) {
  // Without a GitHub reader there is nothing to load here, so the section stays out.
  if (checks == null || (checks is ChecksState.Loaded && checks.items.isEmpty())) return
  var showPassed by remember { mutableStateOf(false) }
  ClawSectionLabel(nativeString("Checks"), Modifier.padding(start = 12.dp, top = 20.dp, end = 12.dp, bottom = 6.dp))
  ChatTaskCard {
    when (checks) {
      ChecksState.Loading -> {
        ChatCheckRow(nativeString("Loading checks"), leading = { ClawSpinner(contentDescription = null, size = 16.dp, strokeWidth = 2.dp) })
      }

      ChecksState.Failed -> {
        ChatCheckRow(
          nativeString("Couldn’t load checks"),
          leading = { ChatCheckIcon(R.drawable.ic_symbol_error, ClawTheme.colors.danger) },
          trailing = { ClawTextButton(nativeString("Retry"), onRetry) },
        )
      }

      is ChecksState.Loaded -> {
        val (finished, open) = checks.items.partition { it.state == "success" || it.state == "neutral" }
        val passed = finished.count { it.state == "success" }
        open.sortedBy { it.state != "failure" }.forEachIndexed { index, check ->
          if (index > 0) ChatTaskCardDivider(44.dp)
          val failed = check.state == "failure"
          ChatCheckRow(
            check.name,
            leading = {
              if (failed) ChatCheckIcon(R.drawable.ic_symbol_close, ClawTheme.colors.danger) else Box(Modifier.size(16.dp), contentAlignment = Alignment.Center) { Box(Modifier.size(7.dp).background(checkColor(check.state), CircleShape)) }
            },
            trailing = { ChatCheckValue(if (failed) nativeString("Failed") else nativeString("Running")) },
          )
        }
        if (finished.isNotEmpty()) {
          if (open.isNotEmpty()) ChatTaskCardDivider(44.dp)
          val expanded = if (showPassed) nativeString("Expanded") else nativeString("Collapsed")
          ChatCheckRow(
            if (passed > 0) nativeString("\${count} passed", passed) else nativeString("Skipped"),
            Modifier.clickable(role = Role.Button) { showPassed = !showPassed }.semantics { stateDescription = expanded },
            leading = { ChatCheckIcon(R.drawable.ic_symbol_check, if (passed > 0) ClawTheme.colors.success else ClawTheme.colors.textMuted) },
            trailing = {
              Icon(
                ImageVector.vectorResource(if (showPassed) R.drawable.ic_symbol_expand_less else R.drawable.ic_symbol_expand_more),
                contentDescription = null,
                modifier = Modifier.size(18.dp),
                tint = ClawTheme.colors.textMuted,
              )
            },
          )
          if (showPassed) {
            finished.sortedBy { it.state != "success" }.forEach { check ->
              ChatTaskCardDivider(44.dp)
              ChatCheckRow(
                check.name,
                leading = { ChatCheckIcon(R.drawable.ic_symbol_check, if (check.state == "success") ClawTheme.colors.success else ClawTheme.colors.textMuted) },
                trailing = { ChatCheckValue(if (check.state == "success") nativeString("Passed") else nativeString("Skipped")) },
              )
            }
          }
        }
      }
    }
  }
}

@Composable
private fun ChatCheckIcon(
  icon: Int,
  tint: Color,
) {
  Icon(ImageVector.vectorResource(icon), contentDescription = null, modifier = Modifier.size(16.dp), tint = tint)
}

@Composable
private fun ChatCheckValue(text: String) {
  Text(text, style = ClawTheme.type.label.copy(fontWeight = FontWeight.Normal), color = ClawTheme.colors.textMuted)
}

@Composable
private fun ChatCheckRow(
  title: String,
  modifier: Modifier = Modifier,
  leading: @Composable () -> Unit,
  trailing: (@Composable () -> Unit)? = null,
) {
  Row(
    modifier.fillMaxWidth().heightIn(min = 50.dp).padding(horizontal = 16.dp, vertical = 8.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(12.dp),
  ) {
    leading()
    Text(title, Modifier.weight(1f), style = ClawTheme.type.body, color = ClawTheme.colors.text)
    trailing?.invoke()
  }
}

@Composable
private fun ChatPullRequestFilesSheet(
  reader: () -> ChatPullRequestReader?,
  pullRequest: ChatPullRequest,
  onBack: () -> Unit,
  onReference: (String) -> Unit,
) {
  var attempt by remember { mutableIntStateOf(0) }
  var changes by remember { mutableStateOf<ChatChanges>(ChatChanges.Loading) }
  LaunchedEffect(pullRequest.url, attempt) {
    changes = ChatChanges.Loading
    val result = reader()?.let { source -> quietly { source.files(pullRequest.url) } }
    changes =
      if (result == null || (result.files.isEmpty() && result.truncated)) {
        ChatChanges.Failed(nativeString("GitHub didn’t return these files. Your workspace changes are separate."))
      } else {
        ChatChanges.Ready(
          withContext(Dispatchers.Default) { prepareSessionDiffFiles(result.files) },
          if (result.truncated) nativeString("Large pull request: some files are only on GitHub.") else null,
        )
      }
  }
  ChatChangesSheet(
    changes = changes,
    source = "${pullRequest.stateLabel()} #${pullRequest.number}",
    referenceSource = pullRequest.reference,
    onRetry = { attempt++ },
    onDismiss = onBack,
    onReference = onReference,
  )
}

/** Shares only the address. Nobody gains access to the chat. */
@Composable
private fun ChatPullRequestShareSheet(
  pullRequest: ChatPullRequest,
  onAddToDraft: () -> Unit,
  onBack: () -> Unit,
  onDismiss: () -> Unit,
) {
  val context = LocalContext.current
  ClawSheet(title = nativeString("Share link"), onDismissRequest = onDismiss, onBack = onBack) {
    Column(Modifier.padding(horizontal = 16.dp, vertical = 8.dp)) {
      Text(pullRequest.title.ifBlank { pullRequest.reference }, style = ClawTheme.type.section, color = ClawTheme.colors.text)
      Text(pullRequest.url, Modifier.padding(top = 4.dp), style = ClawTheme.type.label.copy(fontWeight = FontWeight.Normal), color = ClawTheme.colors.textMuted)
    }
    ClawRow(
      title = "OpenClaw",
      detail = nativeString("Add to this draft"),
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_chat_bubble_outline),
      horizontalPadding = 16.dp,
      onClick = onAddToDraft,
    )
    ClawRow(
      title = nativeString("Other apps"),
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_share),
      horizontalPadding = 16.dp,
      onClick = {
        val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, pullRequest.url)
        runCatching { context.startActivity(Intent.createChooser(send, null)) }
        onDismiss()
      },
    )
  }
}
