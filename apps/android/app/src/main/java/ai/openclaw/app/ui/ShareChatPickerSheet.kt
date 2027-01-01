package ai.openclaw.app.ui

import ai.openclaw.app.ChatShareDraft
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawIconBadge
import ai.openclaw.app.ui.design.ClawIcons
import ai.openclaw.app.ui.design.ClawTextField
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

/** Asks which chat receives content shared from another app; dismissing discards the share. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ShareChatPickerSheet(
  viewModel: MainViewModel,
  share: ChatShareDraft,
) {
  val sessions by viewModel.chatSessions.collectAsState()
  val currentSessionKey by viewModel.chatSessionKey.collectAsState()
  val isConnected by viewModel.isConnected.collectAsState()
  val rosterRead by viewModel.sessionRosterRead.collectAsState()
  var query by rememberSaveable { mutableStateOf("") }
  var newChatFailed by remember(share.id) { mutableStateOf(false) }
  val search = rememberSessionBrowserSearchState(viewModel, sessions, query, archived = false)
  // Unlike the thread browser, Home belongs here: it can receive a share like any other thread.
  val rows = search.entries.filter { isSessionVisibleInNavigation(it, currentSessionKey) }.sortedByDescending { it.activityAtMs ?: 0L }
  val rosterMissing = isConnected && search.query.isEmpty() && rosterRead != true
  val searchLabel = nativeString("Search threads")

  // Cold shares open over Overview, whose roster only covers its recent cards.
  SettingsRefreshOnConnect(isConnected) { viewModel.refreshChatSessions(limit = 100) }

  AppModalBottomSheet(
    onDismissRequest = { viewModel.discardShareAwaitingChat(share.id) },
    sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
    containerColor = ClawTheme.colors.surface,
    contentColor = ClawTheme.colors.text,
  ) {
    Column(
      modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp),
      verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
      Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(nativeString("Choose a thread"), modifier = Modifier.semantics { heading() }, style = ClawTheme.type.title)
        Text(sharedContentSummary(viewModel, share), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted, maxLines = 2, overflow = TextOverflow.Ellipsis)
      }
      ShareChatRow(
        title = nativeString("New chat"),
        subtitle = if (newChatFailed) nativeString("Could not start a new chat. Try again.") else null,
        subtitleIsError = newChatFailed,
        icon = Icons.Default.Add,
        modifier = Modifier.testTag("share-new-chat"),
        onClick = { newChatFailed = !viewModel.addShareToNewChat(share.id) },
      )
      // Outside the list, so an arriving roster never puts a thread under the finger.
      if (!isConnected && rows.isEmpty() && query.isBlank()) {
        ShareChatRow(
          title = nativeString("Current thread"),
          subtitle = null,
          icon = ClawIcons.Chat,
          modifier = Modifier.testTag("share-current-chat"),
          onClick = { viewModel.addShareToCurrentChat(share.id) },
        )
      }
      ClawTextField(
        value = query,
        onValueChange = { query = it },
        placeholder = nativeString("Search threads"),
        modifier = Modifier.semantics { contentDescription = searchLabel },
        maxLines = 1,
        outlined = true,
      )
      LazyColumn(
        modifier = Modifier.fillMaxWidth().weight(1f, fill = false).testTag("share-chat-list"),
        contentPadding = PaddingValues(bottom = 24.dp),
      ) {
        items(rows, key = { it.key }) { row ->
          ShareChatRow(
            title = sessionPresentationTitle(row) { if (isHomeSession(row.key, row)) nativeString("Main chat") else nativeString("New chat") },
            subtitle = sessionListSubtitle(row, fallback = nativeString("OpenClaw thread"), activeRunLabel = nativeString("Assistant working")),
            metadata = row.activityAtMs?.let(::relativeSessionTime),
            icon = ClawIcons.Chat,
            onClick = { viewModel.addShareToChat(share.id, row.key, row.ownerAgentId) },
          )
        }
        // The open chat can be listed before the others, so an unread roster is reported below the rows too.
        if (rosterMissing && rosterRead == false) {
          item(key = "status") {
            ShareChatRow(
              title = nativeString("Couldn’t load sessions"),
              subtitle = nativeString("Try again"),
              subtitleIsError = true,
              icon = ClawIcons.Chat,
              modifier = Modifier.testTag("share-retry-threads"),
              onClick = { viewModel.refreshChatSessions(limit = 100) },
            )
          }
        } else if (rosterMissing || rows.isEmpty()) {
          item(key = "status") {
            Text(
              text =
                when {
                  search.loading || rosterMissing -> nativeString("Loading threads…")
                  search.unavailable || (!isConnected && search.query.isEmpty()) -> nativeString("Connecting…")
                  search.query.isNotEmpty() -> nativeString("No matching threads")
                  else -> nativeString("No threads yet")
                },
              modifier = Modifier.padding(vertical = 12.dp),
              style = ClawTheme.type.body,
              color = ClawTheme.colors.textMuted,
            )
          }
        }
      }
    }
  }
}

@Composable
private fun sharedContentSummary(
  viewModel: MainViewModel,
  share: ChatShareDraft,
): String {
  val onlyAttachment = share.attachments.singleOrNull()
  val name by produceState<String?>(null, onlyAttachment) {
    value = onlyAttachment?.let { viewModel.sharedAttachmentName(it) }
  }
  val files =
    when (val count = share.attachments.size) {
      0 -> null
      1 -> name ?: nativeString("1 file")
      else -> nativeString("\$count files", count)
    }
  return listOfNotNull(files, share.text?.trim()?.takeIf(String::isNotEmpty)).joinToString(" · ")
}

@Composable
private fun ShareChatRow(
  title: String,
  subtitle: String?,
  icon: ImageVector,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
  metadata: String? = null,
  subtitleIsError: Boolean = false,
) {
  Row(
    modifier =
      modifier
        .fillMaxWidth()
        .heightIn(min = 58.dp)
        .clip(RoundedCornerShape(ClawTheme.radii.row))
        .clickable(role = Role.Button, onClick = onClick)
        .padding(vertical = 6.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(10.dp),
  ) {
    ClawIconBadge(icon = icon, size = 30.dp, iconSize = 15.dp, color = ClawTheme.colors.surface, borderColor = ClawTheme.colors.borderStrong)
    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
      Text(title, style = ClawTheme.type.body, color = ClawTheme.colors.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
      subtitle?.let {
        Text(
          it,
          modifier = if (subtitleIsError) Modifier.semantics { liveRegion = LiveRegionMode.Polite } else Modifier,
          style = ClawTheme.type.caption,
          color = if (subtitleIsError) ClawTheme.colors.danger else ClawTheme.colors.textSubtle,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
        )
      }
    }
    metadata?.let { Text(it, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted, maxLines = 1) }
  }
}
