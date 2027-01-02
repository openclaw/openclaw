package ai.openclaw.app.ui.chat

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.channelDisplayLabel
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatMessageOrigin
import ai.openclaw.app.chat.ChatPeer
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPersonMark
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.personHue
import ai.openclaw.app.ui.sessionPresentationTitle
import android.text.format.DateFormat
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.launch
import java.util.Date

/** The row to show again when the reader comes back from a source chat. */
internal data class ChatReturnPoint(
  val sessionKey: String,
  val agentId: String?,
  val entryId: String?,
  val offset: Int,
)

internal val ChatTimelineItem.sourceEntryId: String?
  get() =
    when (this) {
      is ChatTimelineItem.Message -> message.entryId
      is ChatTimelineItem.IncomingMessages -> messages.first().message.entryId
      else -> null
    }

/** Names each source and opens only those this reader can still read. */
internal class ChatOriginNavigation(
  val agentName: (String?) -> String,
  val chatTitle: String?,
  private val automationName: (String) -> String?,
  private val sessionTitle: (String) -> String?,
  private val readable: (ChatMessageOrigin) -> Boolean,
  private val onOpen: (ChatMessageOrigin, ChatReturnPoint) -> Unit,
  val arriving: ChatReturnPoint? = null,
  val onArrived: () -> Unit = {},
) {
  fun name(origin: ChatMessageOrigin): String? =
    when {
      origin.name != null -> origin.name
      origin.jobId != null -> automationName(origin.jobId)
      else -> origin.sessionKey?.let(sessionTitle) ?: origin.agentId?.let(agentName).takeIf { !origin.automation }
    }

  fun opener(origin: ChatMessageOrigin): ((ChatReturnPoint) -> Unit)? = if (readable(origin)) ({ point -> onOpen(origin, point) }) else null
}

@Composable
internal fun rememberChatOriginNavigation(
  viewModel: MainViewModel,
  owner: ChatComposerOwner,
  chatTitle: String?,
  origins: List<ChatMessageOrigin>,
  backEnabled: Boolean,
  onOpenAutomation: ((jobId: String) -> Unit)?,
): ChatOriginNavigation {
  val selectionGeneration by viewModel.chatSelectionGeneration.collectAsState()
  val connection by viewModel.gatewayConnectionDisplay.collectAsState()
  val connected = connection.isConnected
  val sessions by viewModel.chatSessions.collectAsState()
  val jobs by viewModel.cronJobs.collectAsState()
  val agents by viewModel.gatewayAgents.collectAsState()
  val scope = key(owner, selectionGeneration, connected) { rememberCoroutineScope() }
  val confirmed = remember(owner, selectionGeneration, connected) { mutableStateMapOf<String, ChatSessionEntry?>() }
  var trail by remember(owner.gatewayStableId) { mutableStateOf(emptyList<Pair<String, ChatReturnPoint>>()) }
  var arriving by remember(owner.gatewayStableId) { mutableStateOf<ChatReturnPoint?>(null) }
  val sources = origins.filterNot { it.automation }.mapNotNull { it.sessionKey }.toSet() - owner.sessionKey
  val unlisted = sources - sessions.map { it.key }.toSet()
  LaunchedEffect(owner, selectionGeneration, connected, sources, unlisted) {
    confirmed.keys.retainAll(sources)
    if (connected) unlisted.forEach { key -> if (key !in confirmed) confirmed[key] = viewModel.describeChatOrigin(key) }
  }

  fun source(key: String): ChatSessionEntry? = if (key in confirmed) confirmed[key] else sessions.firstOrNull { it.key == key }

  val needsJobs = onOpenAutomation != null && jobs.isEmpty() && origins.any { it.jobId != null }
  LaunchedEffect(owner.gatewayStableId, needsJobs) { if (needsJobs) viewModel.refreshCronJobs() }
  val back = trail.lastOrNull()?.takeIf { it.first == owner.sessionKey }?.second
  LaunchedEffect(owner.sessionKey) {
    if (trail.isNotEmpty() && back == null) trail = emptyList()
    if (arriving?.sessionKey != owner.sessionKey) arriving = null
  }
  BackHandler(enabled = backEnabled && back != null) {
    val point = back ?: return@BackHandler
    trail = trail.dropLast(1)
    arriving = point
    viewModel.switchChatSession(point.sessionKey, point.agentId)
  }
  return ChatOriginNavigation(
    agentName = { id -> agents.firstOrNull { it.id == id }?.name?.takeIf(String::isNotBlank) ?: id ?: nativeString("OpenClaw") },
    chatTitle = chatTitle,
    automationName = { id -> jobs.firstOrNull { it.id == id }?.name },
    sessionTitle = { key -> source(key)?.let { sessionPresentationTitle(it) { "" } }?.takeIf(String::isNotBlank) },
    readable = { origin ->
      when {
        origin.automation -> onOpenAutomation != null && jobs.any { it.id == origin.jobId }
        origin.sessionKey == null || origin.sessionKey == owner.sessionKey -> false
        else -> connected && source(origin.sessionKey) != null
      }
    },
    onOpen = { origin, point ->
      val key = origin.sessionKey
      if (origin.automation) {
        origin.jobId?.let { onOpenAutomation?.invoke(it) }
      } else if (key != null) {
        scope.launch {
          val session = viewModel.describeChatOrigin(key)
          if (!viewModel.isCurrentChatSelection(owner, selectionGeneration) || !viewModel.gatewayConnectionDisplay.value.isConnected) return@launch
          confirmed[key] = session
          if (session != null) {
            trail = trail + (key to point)
            viewModel.switchChatSession(key, session.ownerAgentId ?: origin.agentId)
          }
        }
      }
    },
    arriving = arriving?.takeIf { it.sessionKey == owner.sessionKey },
    onArrived = { arriving = null },
  )
}

/** Names the person once above their messages, with the chat and service when it came from a channel. */
@Composable
internal fun ChatPeerName(
  peer: ChatPeer,
  origins: ChatOriginNavigation,
  modifier: Modifier = Modifier,
) {
  val name = peer.agentId?.let(origins.agentName) ?: peer.name
  val source = peer.channel?.let { listOfNotNull(origins.chatTitle, channelDisplayLabel(it)).joinToString(" · ") }
  val style = ClawTheme.type.caption.copy(fontSize = 13.sp, lineHeight = 18.9.sp, letterSpacing = 0.sp)
  FlowRow(
    modifier.padding(bottom = 6.dp),
    horizontalArrangement = Arrangement.spacedBy(6.dp),
    verticalArrangement = Arrangement.spacedBy(2.dp),
    itemVerticalAlignment = Alignment.CenterVertically,
  ) {
    name?.let { ClawPersonMark(it, 20.dp) }
    Text(
      name ?: nativeString("Unknown sender"),
      style = style.copy(fontWeight = if (name == null) FontWeight.Normal else FontWeight.SemiBold),
      color = name?.let { personInk(it) } ?: ClawTheme.colors.textMuted,
    )
    source?.let { Text(it, style = style.copy(fontWeight = FontWeight.Normal), color = ClawTheme.colors.textMuted) }
  }
}

@Composable
private fun personInk(name: String): Color {
  val dark = ClawTheme.colors.canvas.luminance() < 0.5f
  return remember(name, dark) { if (dark) Color.hsl(personHue(name), 0.5f, 0.76f) else Color.hsl(personHue(name), 0.42f, 0.32f) }
}

private val ChatMessageOrigin.icon: Int
  get() = if (jobId != null) R.drawable.ic_symbol_schedule else R.drawable.ic_symbol_forum

/** The source of one incoming message. It is a link only while its chat or automation can be opened. */
@Composable
internal fun ChatOriginLine(
  origin: ChatMessageOrigin,
  origins: ChatOriginNavigation,
  returnPoint: () -> ChatReturnPoint,
) {
  val name = origins.name(origin)
  val label =
    when {
      origin.automation -> listOfNotNull(name, nativeString("Automation")).distinct().joinToString(" · ")
      name != null -> nativeString("Forwarded from \$name", name)
      else -> nativeString("Forwarded message")
    }
  val open = origins.opener(origin)
  Row(
    Modifier
      .clip(CircleShape)
      .then(if (open == null) Modifier else Modifier.clickable(role = Role.Button) { open(returnPoint()) })
      .heightIn(min = ClawTheme.spacing.touchTarget),
    horizontalArrangement = Arrangement.spacedBy(8.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Icon(ImageVector.vectorResource(origin.icon), contentDescription = null, modifier = Modifier.size(18.dp), tint = ClawTheme.colors.textMuted)
    Text(label, Modifier.weight(1f, fill = false), style = ClawTheme.type.label.copy(lineHeight = 19.6.sp), color = ClawTheme.colors.textMuted, maxLines = 2, overflow = TextOverflow.Ellipsis)
  }
}

/** Messages that arrived in a row from the same chat share one source. */
@Composable
internal fun ChatIncomingMessages(
  item: ChatTimelineItem.IncomingMessages,
  origins: ChatOriginNavigation,
  returnPoint: () -> ChatReturnPoint,
  found: Boolean,
  message: @Composable (ChatTimelineItem.Message) -> Unit,
  reveal: String?,
  onRevealed: () -> Unit,
) {
  var expanded by rememberSaveable(item.key) { mutableStateOf(true) }
  LaunchedEffect(found) { if (found) expanded = true }
  val target = reveal?.takeIf { id -> item.messages.any { it.message.id == id } }
  val name = origins.name(item.origin) ?: nativeString("Forwarded messages")
  val count = nativeString("\$count messages", item.messages.size)
  Column {
    ChatActivityLine(label = listOf(name, count).joinToString(" · "), expanded = expanded, onClick = { expanded = !expanded }, icon = item.origin.icon, activity = false)
    if (!expanded && target == null) return@Column
    val line = ClawTheme.colors.border
    item.messages.forEachIndexed { index, entry ->
      val destination =
        if (entry.message.id == target) {
          val requester = remember { BringIntoViewRequester() }
          LaunchedEffect(target) {
            expanded = true
            withFrameNanos { }
            requester.bringIntoView()
            onRevealed()
          }
          Modifier.bringIntoViewRequester(requester)
        } else {
          Modifier
        }
      Column(
        destination
          .fillMaxWidth()
          .drawBehind {
            val width = 2.dp.toPx()
            drawRect(line, topLeft = Offset(if (layoutDirection == LayoutDirection.Rtl) size.width - width else 0f, 0f), size = Size(width, size.height))
          }.padding(start = 18.dp, top = if (index == 0) 10.dp else 4.dp, bottom = 8.dp),
        verticalArrangement = Arrangement.spacedBy(3.dp),
      ) {
        Text(
          listOfNotNull(origins.agentName(item.origin.agentId), incomingTime(entry.message)).joinToString(" · "),
          style = ClawTheme.type.label.copy(fontWeight = FontWeight.Normal, lineHeight = 20.3.sp),
          color = ClawTheme.colors.textMuted,
        )
        message(entry.copy(message = entry.message.copy(timestampMs = null)))
      }
    }
    origins.opener(item.origin)?.let { open ->
      ClawTextButton(nativeString("Open \$name", name), { open(returnPoint()) }, icon = ImageVector.vectorResource(R.drawable.ic_symbol_chat_bubble_outline))
    }
  }
}

@Composable
private fun incomingTime(message: ChatMessage): String? {
  val context = LocalContext.current
  return message.timestampMs?.let { DateFormat.getTimeFormat(context).format(Date(it)) }
}
