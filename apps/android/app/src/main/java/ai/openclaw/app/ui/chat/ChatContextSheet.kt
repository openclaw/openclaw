package ai.openclaw.app.ui.chat

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatCompaction
import ai.openclaw.app.chat.ChatContextCategory
import ai.openclaw.app.chat.ChatContextCategory.Kind
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatMessageCost
import ai.openclaw.app.chat.ChatMessageUsage
import ai.openclaw.app.chat.chatContextCategories
import ai.openclaw.app.chat.isTranscriptOnlyOpenClawAssistant
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.operatorScopesAllowAdmin
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawRowValue
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.launch
import java.util.Locale

@Composable
internal fun ChatContextSheet(
  viewModel: MainViewModel,
  onDismiss: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val sessionKey by viewModel.chatSessionKey.collectAsState()
  val mainSessionKey by viewModel.mainSessionKey.collectAsState()
  val sessions by viewModel.chatSessions.collectAsState()
  val messages by viewModel.chatMessages.collectAsState()
  val connection by viewModel.gatewayConnectionDisplay.collectAsState()
  val scopes by viewModel.operatorScopes.collectAsState()
  val runs by viewModel.pendingRunCount.collectAsState()
  val activeRun by viewModel.chatSelectedActiveRunPresentation.collectAsState()
  val session = sessions.firstOrNull { isActiveSessionChoice(it.key, sessionKey, mainSessionKey) }
  val usage = resolveChatContextUsage(sessionKey, mainSessionKey, sessions)
  val scope = rememberCoroutineScope()
  var categories by remember(session?.key, session?.sessionId) { mutableStateOf<List<ChatContextCategory>?>(null) }
  var loading by remember(session?.key, session?.sessionId) { mutableStateOf(true) }
  var attempt by remember { mutableIntStateOf(0) }
  var compacting by remember(session?.key) { mutableStateOf(false) }
  var compaction by remember(session?.key) { mutableStateOf<ChatCompaction?>(null) }
  LaunchedEffect(session?.key, session?.sessionId, usage.totalTokens, connection.isConnected, attempt) {
    val used = usage.totalTokens
    if (session == null || used == null || !connection.isConnected) {
      loading = false
      return@LaunchedEffect
    }
    loading = categories == null
    categories = viewModel.loadChatContextReport(session)?.let { chatContextCategories(it, used) }
    loading = false
  }
  val canCompact = connection.isConnected && operatorScopesAllowAdmin(scopes) && runs == 0 && activeRun.count == 0 && usage.totalTokens != null
  val compact = {
    if (canCompact && !compacting && viewModel.chatSessionKey.value == sessionKey && operatorScopesAllowAdmin(viewModel.operatorScopes.value)) {
      compacting = true
      compaction = null
      scope.launch {
        compaction = viewModel.compactChatSession(sessionKey)
        compacting = false
        if (compaction == ChatCompaction.Done) onDismiss()
      }
    }
    Unit
  }
  ClawSheet(
    title = nativeString("Context"),
    onDismissRequest = onDismiss,
    modifier = modifier,
    footer =
      if (canCompact) {
        { ClawSecondaryButton(nativeString("Compact"), compact, enabled = !compacting, loading = compacting) }
      } else {
        null
      },
  ) {
    if (compaction == ChatCompaction.NothingToCompact) {
      ClawStatusStrip(nativeString("Nothing to compact yet"), Modifier.padding(horizontal = 8.dp, vertical = 4.dp), icon = ImageVector.vectorResource(R.drawable.ic_symbol_info))
    }
    if (canCompact && compaction == ChatCompaction.Failed) {
      ClawStatusStrip(
        nativeString("Couldn’t compact this chat"),
        Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
        actionLabel = nativeString("Retry"),
        onAction = compact,
      )
    }
    ChatContextContent(usage, categories, loading, connection.isConnected, latestCallUsage(messages), latestChatMessageCost(messages), onRetry = { attempt += 1 })
  }
}

@Composable
internal fun ColumnScope.ChatContextContent(
  usage: ChatContextUsage,
  categories: List<ChatContextCategory>?,
  loading: Boolean,
  connected: Boolean,
  latestCall: ChatMessageUsage?,
  cost: ChatMessageCost?,
  onRetry: () -> Unit,
) {
  var open by remember { mutableStateOf<Kind?>(null) }
  var runOpen by remember { mutableStateOf(false) }
  val summary = chatContextSummary(usage)
  val simple = summary == null || summary.overLimit
  ChatContextMeter(usage, summary, categories.orEmpty().takeUnless { simple }.orEmpty())
  when {
    (usage.totalTokens ?: 0L) == 0L -> {}

    categories != null && simple -> {
      val byKind = categories.associate { it.kind to it.tokens }
      ChatContextPlainRow(R.drawable.ic_symbol_chat, nativeString("Messages"), byKind[Kind.Messages])
      ChatContextPlainRow(R.drawable.ic_symbol_description, nativeString("Files"), byKind[Kind.Files])
      val shared = listOf(Kind.Tools, Kind.Skills, Kind.System).map { byKind[it] }
      ChatContextPlainRow(R.drawable.ic_symbol_extension, nativeString("Tools and skills"), if (shared.any { it == null }) null else shared.sumOf { it ?: 0 })
    }

    categories != null -> {
      categories.forEach { category ->
        val expanded = open == category.kind
        ChatContextCategoryRow(category, expanded) { open = category.kind.takeUnless { expanded } }
        if (expanded) {
          category.entries.sortedByDescending { it.tokens ?: 0 }.forEach { entry ->
            Row(
              Modifier.fillMaxWidth().heightIn(min = 36.dp).padding(start = 52.dp, top = 6.dp, end = 22.dp, bottom = 6.dp),
              horizontalArrangement = Arrangement.spacedBy(16.dp),
              verticalAlignment = Alignment.CenterVertically,
            ) {
              Text(entry.name, Modifier.weight(1f), style = ClawTheme.type.label.copy(lineHeight = 21.sp), color = ClawTheme.colors.textMuted)
              ClawRowValue(contextTokens(entry.tokens))
            }
          }
        }
      }
    }

    loading -> {
      ClawStatusStrip(nativeString("Loading inputs"), Modifier.padding(horizontal = 8.dp, vertical = 4.dp))
    }

    else -> {
      ClawStatusStrip(
        if (connected) nativeString("Input details unavailable") else nativeString("Last known usage"),
        Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_info),
        actionLabel = nativeString("Retry"),
        onAction = onRetry,
      )
    }
  }
  if ((usage.totalTokens == null || !simple) && (usage.inputTokens != null || usage.outputTokens != null)) {
    HorizontalDivider(Modifier.padding(horizontal = 12.dp, vertical = 10.dp), thickness = 1.dp, color = ClawTheme.colors.border)
    ClawRow(
      title = nativeString("Last run"),
      detail = nativeString("\$input input · \$output output", contextTokens(usage.inputTokens), contextTokens(usage.outputTokens)),
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_history),
      horizontalPadding = 16.dp,
      onClick = { runOpen = !runOpen },
    )
    if (runOpen) ChatContextRunDetails(usage, latestCall, cost)
  }
}

@Composable
private fun ChatContextMeter(
  usage: ChatContextUsage,
  summary: ChatContextSummary?,
  categories: List<ChatContextCategory>,
) {
  val used = usage.totalTokens
  val limit = usage.contextTokens?.takeIf { it > 0 }
  val about = if (usage.totalTokensFresh == false) "~" else ""
  val title =
    when {
      summary != null -> nativeString("\$percent% used", about + summary.percent)
      used != null -> nativeString("\$count tokens used", about + contextTokens(used))
      else -> nativeString("Usage unavailable")
    }
  val detail =
    when {
      used == null || limit == null -> nativeString("Context limit unavailable").takeIf { used != null }
      used > limit -> nativeString("\$used of \$limit tokens · \$over over the limit", about + contextTokens(used), contextTokens(limit), contextTokens(used - limit))
      else -> nativeString("\$used of \$limit tokens · \$free free", about + contextTokens(used), contextTokens(limit), contextTokens(limit - used))
    }
  Column(Modifier.fillMaxWidth().padding(start = 16.dp, top = 8.dp, end = 16.dp, bottom = 14.dp)) {
    Text(title, style = ClawTheme.type.title, color = ClawTheme.colors.text)
    if (summary != null && limit != null) {
      Row(
        Modifier
          .padding(top = 12.dp, bottom = 8.dp)
          .fillMaxWidth()
          .height(12.dp)
          .clip(RoundedCornerShape(8.dp))
          .background(ClawTheme.colors.surfacePressed)
          .semantics {
            contentDescription = detail.orEmpty()
            progressBarRangeInfo = ProgressBarRangeInfo(summary.fraction, 0f..1f)
          },
      ) {
        val segments = categories.mapNotNull { category -> category.tokens?.takeIf { it > 0 }?.let { category.kind to it.toFloat() / limit } }
        val measured = categories.isNotEmpty() && categories.none { it.tokens == null } && segments.sumOf { it.second.toDouble() } <= 1.0
        if (measured) {
          segments.forEach { (kind, share) -> Box(Modifier.fillMaxHeight().weight(share).background(contextColor(kind))) }
          val rest = 1f - segments.sumOf { it.second.toDouble() }.toFloat()
          if (rest > 0f) Box(Modifier.weight(rest))
        } else {
          Box(Modifier.fillMaxHeight().fillMaxWidth(summary.fraction).background(ClawTheme.colors.accent))
        }
      }
    }
    detail?.let { Text(it, style = ClawTheme.type.caption.copy(fontSize = 14.sp, lineHeight = 20.sp), color = ClawTheme.colors.textMuted) }
  }
}

@Composable
private fun ChatContextPlainRow(
  icon: Int,
  title: String,
  tokens: Long?,
) = ClawRow(title, icon = ImageVector.vectorResource(icon), value = contextTokens(tokens), horizontalPadding = 16.dp)

@Composable
private fun ChatContextCategoryRow(
  category: ChatContextCategory,
  expanded: Boolean,
  onToggle: () -> Unit,
) {
  val expandable = category.entries.isNotEmpty()
  val state = if (expanded) nativeString("Expanded") else nativeString("Collapsed")
  ClawRow(
    title = contextTitle(category.kind),
    modifier = if (expandable) Modifier.semantics { stateDescription = state } else Modifier,
    horizontalPadding = 16.dp,
    leading = { Box(Modifier.padding(horizontal = 6.dp).size(12.dp).background(contextColor(category.kind), CircleShape)) },
    trailing = {
      Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
        ClawRowValue(contextTokens(category.tokens))
        if (expandable) {
          Icon(
            ImageVector.vectorResource(if (expanded) R.drawable.ic_symbol_expand_less else R.drawable.ic_symbol_expand_more),
            contentDescription = null,
            modifier = Modifier.size(20.dp),
            tint = ClawTheme.colors.textMuted,
          )
        } else {
          Spacer(Modifier.size(20.dp))
        }
      }
    },
    onClick = if (expandable) onToggle else null,
  )
}

@Composable
private fun ChatContextRunDetails(
  usage: ChatContextUsage,
  latestCall: ChatMessageUsage?,
  cost: ChatMessageCost?,
) {
  ClawRow(
    title = nativeString("Cache"),
    detail =
      if (latestCall?.cacheRead == null && latestCall?.cacheWrite == null) {
        nativeString("Unavailable")
      } else {
        nativeString("\$read read · \$written written", contextTokens(latestCall.cacheRead ?: 0), contextTokens(latestCall.cacheWrite ?: 0))
      },
    icon = ImageVector.vectorResource(R.drawable.ic_symbol_cached),
    horizontalPadding = 16.dp,
  )
  val total = usage.estimatedCostUsd ?: cost?.total
  val parts =
    listOf(
      nativeString("Input") to cost?.input,
      nativeString("Output") to cost?.output,
      nativeString("Cache read") to cost?.cacheRead,
      nativeString("Cache write") to cost?.cacheWrite,
    ).filter { (_, value) -> value != null && value.isFinite() && value >= 0 }
  ClawRow(
    title = nativeString("Estimated cost"),
    detail =
      listOfNotNull(
        total?.takeIf { it.isFinite() && it >= 0 }?.let(::formatContextEstimatedCost),
        parts.joinToString(" · ") { (label, value) -> "$label ${formatContextEstimatedCost(value)}" }.takeIf { parts.isNotEmpty() },
      ).joinToString("\n").ifEmpty { nativeString("Unavailable") },
    icon = ImageVector.vectorResource(R.drawable.ic_symbol_payments),
    horizontalPadding = 16.dp,
  )
}

private fun contextTitle(kind: Kind): String =
  when (kind) {
    Kind.Messages -> nativeString("Messages")
    Kind.Files -> nativeString("Files")
    Kind.Tools -> nativeString("Tools")
    Kind.Skills -> nativeString("Skills")
    Kind.System -> nativeString("System instructions")
  }

@Composable
private fun contextColor(kind: Kind): Color =
  when (kind) {
    Kind.Messages -> ClawTheme.colors.accent
    Kind.Files -> ClawTheme.colors.success
    Kind.Tools -> ClawTheme.colors.warning
    Kind.Skills -> ClawTheme.colors.danger
    Kind.System -> ClawTheme.colors.textMuted
  }

internal fun contextTokens(tokens: Long?): String = formatContextUsageTokens(tokens).uppercase(Locale.ROOT)

private fun latestCallUsage(messages: List<ChatMessage>): ChatMessageUsage? = messages.lastOrNull { it.role == "assistant" && !it.isSyntheticDisplay && !it.isTranscriptOnlyOpenClawAssistant() }?.usage

@Composable
internal fun chatContextColor(summary: ChatContextSummary?) =
  if (summary == null || summary.approximate || summary.fraction < 0.85f) {
    ClawTheme.colors.textMuted
  } else {
    lerp(ClawTheme.colors.warning, ClawTheme.colors.danger, ((summary.fraction - 0.85f) / 0.1f).coerceIn(0f, 1f))
  }
