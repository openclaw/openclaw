package ai.openclaw.app.ui.chat

import ai.openclaw.app.GatewayAgentSummary
import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.AgentPickerAvatar
import ai.openclaw.app.ui.FloatingIconButton
import ai.openclaw.app.ui.FoldAwareDropdownMenu
import ai.openclaw.app.ui.FoldAwareMenuItem
import ai.openclaw.app.ui.design.ClawSpinner
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.sessionPresentationTitle
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

internal fun chatHeaderSessionTitle(
  session: ChatSessionEntry?,
  unnamedTitle: () -> String,
): String = session?.let { sessionPresentationTitle(it, unnamedTitle) } ?: unnamedTitle()

internal val chatHeaderHeight = 48.dp

@Composable
internal fun ChatHeader(
  sessionOwner: ChatComposerOwner,
  activeAgent: GatewayAgentSummary?,
  agentName: String,
  sessionTitle: String,
  showIdentity: Boolean,
  sessionCreating: Boolean,
  showSidebarButton: Boolean,
  onOpenSidebar: () -> Unit,
  onOpenChatInfo: (() -> Unit)?,
  jumpMenuAction: (() -> Unit)?,
  menuItems: List<FoldAwareMenuItem>,
  moreItems: List<FoldAwareMenuItem>,
  audience: @Composable () -> Unit = {},
) {
  var openedActions by remember(sessionOwner) { mutableStateOf<List<FoldAwareMenuItem>?>(null) }
  var openedMore by remember(sessionOwner) { mutableStateOf<List<FoldAwareMenuItem>?>(null) }
  val moreIcon = ImageVector.vectorResource(R.drawable.ic_symbol_more_horiz)
  val jumpLabel = nativeString("Jump to latest")
  val moreLabel = nativeString("More")
  val currentActions =
    buildList {
      if (jumpMenuAction != null) {
        add(FoldAwareMenuItem("jump", jumpLabel, { jumpMenuAction.invoke() }))
      }
      addAll(menuItems)
      if (moreItems.isNotEmpty()) {
        add(FoldAwareMenuItem("more", moreLabel, { openedMore = moreItems }, moreIcon, startsGroup = menuItems.isNotEmpty()))
      }
    }
  Row(
    modifier = Modifier.fillMaxWidth().heightIn(min = chatHeaderHeight).padding(horizontal = 12.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    if (showSidebarButton) FloatingIconButton(R.drawable.ic_symbol_menu, nativeString("Show Sidebar"), onOpenSidebar)
    Box(Modifier.weight(1f)) {
      if (showIdentity) ChatIdentity(activeAgent, agentName, sessionTitle, sessionCreating, onOpenChatInfo)
    }
    audience()
    Box {
      FloatingIconButton(R.drawable.ic_symbol_more_vert, nativeString("Chat actions"), { openedActions = currentActions })
      FoldAwareDropdownMenu(
        expanded = openedActions != null,
        onDismissRequest = { openedActions = null },
        items = openedActions?.let { stabilizeChatHeaderMenuItems(it, currentActions) }.orEmpty(),
        minWidth = 258.dp,
      )
      FoldAwareDropdownMenu(
        expanded = openedMore != null,
        onDismissRequest = { openedMore = null },
        items = openedMore?.let { stabilizeChatHeaderMenuItems(it, moreItems) }.orEmpty(),
        minWidth = 258.dp,
      )
    }
  }
}

internal fun stabilizeChatHeaderMenuItems(
  opened: List<FoldAwareMenuItem>,
  latest: List<FoldAwareMenuItem>,
): List<FoldAwareMenuItem> {
  val byId = latest.associateBy { it.id }
  return opened.map { item ->
    val current = byId[item.id]
    if (current != null && current.label == item.label) {
      item.copy(
        onClick = current.onClick,
        enabled = current.enabled,
        iconContent = current.iconContent ?: item.iconContent,
      )
    } else {
      item.copy(onClick = {}, enabled = false)
    }
  }
}

@Composable
private fun ChatIdentity(
  agent: GatewayAgentSummary?,
  agentName: String,
  sessionTitle: String,
  sessionCreating: Boolean,
  onOpenChatInfo: (() -> Unit)?,
) {
  val description = listOfNotNull(agentName, sessionTitle, nativeString("Chat info").takeIf { onOpenChatInfo != null }).joinToString(" · ")
  Row(
    modifier =
      Modifier
        .heightIn(min = ClawTheme.spacing.touchTarget)
        .clip(RoundedCornerShape(ClawTheme.radii.button))
        .then(if (onOpenChatInfo == null) Modifier else Modifier.clickable(role = Role.Button, onClick = onOpenChatInfo))
        .padding(horizontal = 4.dp)
        .semantics(mergeDescendants = true) { contentDescription = description },
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    AgentPickerAvatar(agent ?: GatewayAgentSummary(id = agentName, name = agentName, emoji = null), size = 32)
    Text(
      text = agentName,
      modifier = Modifier.weight(1f, fill = false).clearAndSetSemantics {},
      style = ClawTheme.type.body.copy(lineHeight = 23.2.sp, letterSpacing = (-0.3).sp, fontWeight = FontWeight.SemiBold),
      color = ClawTheme.colors.text,
      maxLines = 1,
      overflow = TextOverflow.Ellipsis,
    )
    if (sessionCreating) ClawSpinner(contentDescription = nativeString("Loading"), size = 14.dp, strokeWidth = 2.dp)
  }
}

@Composable
internal fun ChatContextRing(usage: ChatContextUsage) {
  val summary = chatContextSummary(usage)
  CircularProgressIndicator(
    progress = { summary?.fraction ?: 0f },
    modifier = Modifier.size(18.dp).clearAndSetSemantics { summary?.let { stateDescription = it.detail } },
    color = chatContextColor(summary),
    trackColor = ClawTheme.colors.borderStrong,
    strokeWidth = 2.dp,
  )
}
