package ai.openclaw.app.ui.chat

import ai.openclaw.app.GatewayAgentSummary
import ai.openclaw.app.R
import ai.openclaw.app.SessionCatalog
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.SessionBranch
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.FoldAwareDropdownMenu
import ai.openclaw.app.ui.FoldAwareMenuItem
import ai.openclaw.app.ui.design.ClawAgentAvatar
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.agentAvatarSource
import ai.openclaw.app.ui.design.sessionColor
import ai.openclaw.app.ui.sessionPresentationTitle
import ai.openclaw.app.ui.sidebarCatalogHosts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowDownward
import androidx.compose.material.icons.filled.ArrowDropDown
import androidx.compose.material.icons.filled.CreateNewFolder
import androidx.compose.material.icons.filled.Dashboard
import androidx.compose.material.icons.filled.Difference
import androidx.compose.material.icons.filled.Language
import androidx.compose.material.icons.filled.Menu
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

internal fun chatHeaderSessionTitle(
  session: ChatSessionEntry?,
  unnamedTitle: () -> String,
): String = session?.let { sessionPresentationTitle(it, unnamedTitle) } ?: unnamedTitle()

internal fun chatHeaderProjectLabel(
  sessionKey: String,
  catalogs: List<SessionCatalog>,
): String? {
  val normalizedKey = sessionKey.trim().takeIf(String::isNotEmpty) ?: return null
  return sidebarCatalogHosts(catalogs)
    .asSequence()
    .flatMap { it.workspaces.asSequence() }
    .firstOrNull { workspace -> workspace.sessions.any { it.sessionKey == normalizedKey } }
    ?.label
}

@Composable
internal fun ChatHeader(
  sessionOwner: ChatComposerOwner,
  contextUsage: ChatContextUsage,
  contextEnabled: Boolean,
  onOpenContext: () -> Unit,
  onFind: () -> Unit,
  activeAgent: GatewayAgentSummary?,
  projectLabel: String?,
  sessionTitle: String,
  sessionColor: String?,
  showSidebarButton: Boolean,
  onOpenSidebar: () -> Unit,
  onJumpToLatest: (() -> Unit)?,
  healthOk: Boolean,
  pendingRunCount: Int,
  waitingForApproval: Boolean,
  sessionCreating: Boolean,
  newChatEnabled: Boolean,
  workspaceGit: Boolean,
  sessionDiffAvailable: Boolean,
  branches: List<SessionBranch>,
  branchSwitchEnabled: Boolean,
  onNewChatInWorktree: () -> Unit,
  modelDiscoveryRetrying: Boolean,
  onRefresh: () -> Unit,
  onOpenDashboard: () -> Unit,
  onOpenBrowser: (() -> Unit)?,
  onOpenReviewDiff: () -> Unit,
  onOpenBranchSwitcher: () -> Unit,
) {
  var actionsMenuExpanded by remember(sessionOwner) { mutableStateOf(false) }
  val newChatInWorktreeLabel = stringResource(R.string.new_chat_in_worktree)
  val findIcon = ImageVector.vectorResource(R.drawable.ic_symbol_search)
  val statusLabel =
    when {
      sessionCreating -> nativeString("Loading")
      waitingForApproval -> nativeString("Waiting for approval")
      pendingRunCount > 0 -> nativeString("Working")
      healthOk -> nativeString("Ready")
      else -> nativeString("Not ready")
    }
  val statusColor =
    when {
      waitingForApproval || pendingRunCount > 0 -> ClawTheme.colors.warning
      healthOk -> ClawTheme.colors.success
      else -> ClawTheme.colors.danger
    }

  Box(modifier = Modifier.fillMaxWidth().heightIn(min = ClawTheme.spacing.touchTarget)) {
    Box(
      modifier = Modifier.align(Alignment.CenterStart).size(ClawTheme.spacing.touchTarget),
      contentAlignment = Alignment.Center,
    ) {
      if (showSidebarButton) {
        HeaderIcon(
          icon = Icons.Default.Menu,
          contentDescription = nativeString("Show Sidebar"),
          onClick = onOpenSidebar,
        )
      }
    }
    Row(
      modifier =
        Modifier
          .align(Alignment.CenterStart)
          .fillMaxWidth()
          .padding(start = 52.dp, end = if (onJumpToLatest != null) 100.dp else 52.dp)
          .clearAndSetSemantics {
            contentDescription = listOfNotNull(projectLabel, sessionTitle, statusLabel).joinToString(", ")
          },
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(9.dp),
    ) {
      val resolvedSessionColor = ClawTheme.colors.sessionColor(sessionColor)
      val avatarFallback =
        activeAgent
          ?.emoji
          ?.trim()
          ?.takeIf(String::isNotEmpty)
          ?: activeAgent
            ?.name
            ?.trim()
            ?.firstOrNull()
            ?.uppercaseChar()
            ?.toString()
          ?: "O"
      Box(
        modifier =
          Modifier
            .size(30.dp)
            .background(resolvedSessionColor ?: Color.Transparent, CircleShape),
        contentAlignment = Alignment.Center,
      ) {
        ClawAgentAvatar(
          source = activeAgent?.let(::agentAvatarSource),
          size = 26.dp,
        ) {
          Box(
            modifier = Modifier.size(26.dp).background(ClawTheme.colors.surfaceRaised, CircleShape),
            contentAlignment = Alignment.Center,
          ) {
            Text(
              text = avatarFallback,
              style = ClawTheme.type.caption.copy(fontWeight = FontWeight.Medium),
              color = ClawTheme.colors.text,
              maxLines = 1,
            )
          }
        }
      }
      Column(modifier = Modifier.weight(1f)) {
        projectLabel?.let { project ->
          Text(
            text = project,
            style = chatProjectStyle(),
            color = ClawTheme.colors.textMuted,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
          )
        }
        Row(
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
          Text(
            text = sessionTitle,
            style = chatTitleStyle(),
            color = ClawTheme.colors.text,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f, fill = false),
          )
          if (sessionCreating) {
            CircularProgressIndicator(modifier = Modifier.size(12.dp), strokeWidth = 1.5.dp, color = ClawTheme.colors.textMuted)
          } else {
            Box(modifier = Modifier.size(6.dp).background(statusColor, CircleShape))
          }
        }
      }
    }
    Row(modifier = Modifier.align(Alignment.CenterEnd)) {
      if (onJumpToLatest != null) {
        HeaderIcon(
          icon = Icons.Default.ArrowDownward,
          contentDescription = nativeString("Jump to latest"),
          onClick = onJumpToLatest,
        )
      }
      Box {
        HeaderIcon(
          icon = Icons.Default.MoreVert,
          contentDescription = nativeString("Chat actions"),
          onClick = { actionsMenuExpanded = true },
        )
        FoldAwareDropdownMenu(
          expanded = actionsMenuExpanded,
          onDismissRequest = { actionsMenuExpanded = false },
          items =
            buildList {
              add(
                FoldAwareMenuItem(
                  "refresh",
                  if (modelDiscoveryRetrying) nativeString("Refreshing") else nativeString("Refresh chat"),
                  onRefresh,
                  Icons.Default.Refresh,
                  enabled = !modelDiscoveryRetrying,
                ),
              )
              add(
                FoldAwareMenuItem(
                  "context",
                  nativeString("Context"),
                  onOpenContext,
                  enabled = contextEnabled,
                  iconContent = {
                    val summary = chatContextSummary(contextUsage)
                    CircularProgressIndicator(
                      progress = { summary?.fraction ?: 0f },
                      modifier = Modifier.size(18.dp).clearAndSetSemantics { summary?.let { stateDescription = it.detail } },
                      color = chatContextColor(summary),
                      trackColor = ClawTheme.colors.borderStrong,
                      strokeWidth = 2.dp,
                    )
                  },
                ),
              )
              add(FoldAwareMenuItem("find", nativeString("Find in chat"), onFind, findIcon))
              if (branches.size > 1) {
                add(
                  FoldAwareMenuItem(
                    "branches",
                    nativeString("Switch branch"),
                    onOpenBranchSwitcher,
                    Icons.Default.ArrowDropDown,
                    enabled = branchSwitchEnabled,
                  ),
                )
              }
              if (sessionDiffAvailable) {
                add(FoldAwareMenuItem("review-diff", nativeString("Review changes"), onOpenReviewDiff, Icons.Default.Difference))
              }
              add(FoldAwareMenuItem("dashboard", nativeString("Dashboard"), onOpenDashboard, Icons.Default.Dashboard))
              onOpenBrowser?.let { add(FoldAwareMenuItem("browser", nativeString("Agent browser"), it, Icons.Default.Language)) }
              if (workspaceGit) {
                add(FoldAwareMenuItem("worktree", newChatInWorktreeLabel, onNewChatInWorktree, Icons.Default.CreateNewFolder, enabled = newChatEnabled))
              }
            },
        )
      }
    }
  }
}

@Composable
private fun HeaderIcon(
  icon: androidx.compose.ui.graphics.vector.ImageVector,
  contentDescription: String,
  onClick: () -> Unit,
) {
  Surface(
    onClick = onClick,
    modifier = Modifier.size(ClawTheme.spacing.touchTarget),
    shape = CircleShape,
    color = Color.Transparent,
    contentColor = ClawTheme.colors.text,
  ) {
    Box(contentAlignment = Alignment.Center) {
      Icon(imageVector = icon, contentDescription = contentDescription, modifier = Modifier.size(20.dp))
    }
  }
}

@Composable
internal fun chatProjectStyle(): TextStyle = ClawTheme.type.caption.copy(fontSize = ClawTheme.type.captionSmall.fontSize, lineHeight = 13.sp, fontWeight = FontWeight.Normal)

@Composable
internal fun chatTitleStyle(): TextStyle = ClawTheme.type.title.copy(fontSize = ClawTheme.type.section.fontSize, lineHeight = 18.sp, fontWeight = FontWeight.Medium)
