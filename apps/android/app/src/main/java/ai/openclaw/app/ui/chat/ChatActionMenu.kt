package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatReplyTarget
import ai.openclaw.app.chat.MessageSpeechPhase
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawRowIcon
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawTheme
import androidx.activity.compose.BackHandler
import androidx.annotation.DrawableRes
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp

/** One row of the sheet that opens when a message is held. */
internal data class ChatMessageAction(
  @DrawableRes val icon: Int,
  val label: String,
  val onClick: () -> Unit,
)

private class HeldMessage(
  val author: String,
  val text: String,
  /** What the bubble shows, also while the whole text is still out of reach. */
  val preview: String,
  /** People type plain text, so only replies are Markdown. */
  val isMarkdown: Boolean,
  val photo: (@Composable () -> Unit)?,
  val details: ChatMessageDetails?,
  val reactions: ChatMessageReactionState?,
  val quotes: ChatPassageQuotes,
  val actions: List<ChatMessageAction>,
  /** Rows below the divider. A row with a page opens it in the same sheet. */
  val moreActions: List<Pair<ChatMessageAction, HeldMessagePage?>>,
)

private enum class HeldMessagePage {
  Actions,
  SelectText,
  Details,
  Reactions,
}

/** Opens the actions of the message around a part that has its own tap, such as a photo or a file. Null when it has none. */
internal val LocalChatHoldMessage = staticCompositionLocalOf<(() -> Unit)?> { null }

/** Holding a message opens a sheet with a preview of it and only the actions it supports. */
@Composable
internal fun ChatMessageActionHost(
  text: String,
  onReply: (ChatReplyTarget) -> Unit,
  modifier: Modifier = Modifier,
  author: String = "",
  preview: String = text,
  entryId: String? = null,
  onReplyInNewChat: ((ChatReplyTarget) -> Unit)? = null,
  photo: (@Composable () -> Unit)? = null,
  details: ChatMessageDetails? = null,
  showSessionActions: Boolean = false,
  onRewind: (() -> Unit)? = null,
  onFork: (() -> Unit)? = null,
  peer: Boolean = false,
  enabled: Boolean = true,
  speechPhase: MessageSpeechPhase? = null,
  onToggleListen: (() -> Unit)? = null,
  reactions: ChatMessageReactionState? = null,
  user: Boolean = false,
  onReadFull: (() -> Unit)? = null,
  mediaActions: List<ChatMessageAction> = emptyList(),
  onShareMedia: (() -> Unit)? = null,
  content: @Composable () -> Unit,
) {
  val context = LocalContext.current
  val keyboard = LocalSoftwareKeyboardController.current
  val readers = rememberChatReaders()
  val photoLabel = nativeString("Photo")
  val own = user && author == nativeString("You")
  val quotes =
    ChatPassageQuotes(
      here = { passage -> onReply(ChatReplyTarget(author, passage, entryId, excerpt = true, own = own)) },
      newChat = onReplyInNewChat?.let { open -> { passage -> open(ChatReplyTarget(author, passage, excerpt = true, own = own)) } },
    )
  val shareText = { shareChatMessage(context, text) }
  val actions =
    buildList {
      if (text.isNotBlank()) {
        add(ChatMessageAction(R.drawable.ic_symbol_content_copy, nativeString("Copy")) { copyChatText(context, text) })
        onToggleListen?.let { toggle ->
          add(
            when (speechPhase) {
              MessageSpeechPhase.Preparing -> ChatMessageAction(R.drawable.ic_symbol_stop_circle, nativeString("Cancel audio"), toggle)
              MessageSpeechPhase.Speaking -> ChatMessageAction(R.drawable.ic_symbol_stop_circle, nativeString("Stop reading"), toggle)
              MessageSpeechPhase.Failed, MessageSpeechPhase.AudioInUse, null -> ChatMessageAction(R.drawable.ic_symbol_volume_up, nativeString("Listen"), toggle)
            },
          )
        }
      }
      when {
        onShareMedia != null -> add(ChatMessageAction(R.drawable.ic_symbol_share, if (photo == null) nativeString("Share") else nativeString("Share photo"), onShareMedia))
        text.isNotBlank() -> add(ChatMessageAction(R.drawable.ic_symbol_share, nativeString("Share"), shareText))
      }
      addAll(mediaActions)
    }
  val moreActions =
    buildList {
      fun row(
        @DrawableRes icon: Int,
        label: String,
        page: HeldMessagePage? = null,
        onClick: () -> Unit = {},
      ) = add(ChatMessageAction(icon, label, onClick) to page)

      if (reactions?.onReact != null) row(R.drawable.ic_symbol_add_reaction, nativeString("React"), HeldMessagePage.Reactions)
      if (text.isNotBlank() || entryId != null) {
        row(R.drawable.ic_symbol_reply, nativeString("Reply")) { onReply(ChatReplyTarget(author, if (text.isBlank() && photo != null) photoLabel else preview, entryId, own = own)) }
      }
      onReadFull?.let { row(R.drawable.ic_symbol_open_in_full, nativeString("Read full message"), onClick = it) }
      if (text.isNotBlank()) {
        row(R.drawable.ic_symbol_text_select_start, nativeString("Select text"), HeldMessagePage.SelectText)
        if (onShareMedia != null) row(R.drawable.ic_symbol_share, nativeString("Share text"), onClick = shareText)
      }
      if (details != null) row(R.drawable.ic_symbol_info, nativeString("Details"), HeldMessagePage.Details)
      if (showSessionActions) {
        onFork?.let { row(R.drawable.ic_symbol_account_tree, nativeString("Fork from here"), onClick = it) }
        onRewind?.let { row(R.drawable.ic_symbol_history, nativeString("Rewind to here"), onClick = it) }
      }
    }
  if (!enabled || (actions.isEmpty() && moreActions.isEmpty() && reactions?.summaries.isNullOrEmpty())) {
    Box(modifier = modifier) { content() }
    return
  }

  // The sheet outlives this row, so it reads the newest state the row had.
  val held by rememberUpdatedState(HeldMessage(author, text, preview, !user, photo, details, reactions, quotes, actions, moreActions))
  val open = { page: HeldMessagePage -> readers.open(reading = false) { onDismiss -> HeldMessageSheet(held, page, onDismiss) } }
  val currentOpen by rememberUpdatedState(open)
  val holdMessage = remember { { currentOpen(HeldMessagePage.Actions) } }
  Layout(
    content = {
      CompositionLocalProvider(LocalChatHoldMessage provides holdMessage) { Box { content() } }
      if (!reactions?.summaries.isNullOrEmpty()) ChatReactionMark(reactions, onUserMessage = user) { open(HeldMessagePage.Reactions) }
    },
    modifier =
      modifier.combinedClickable(
        onClick = { keyboard?.hide() },
        onLongClick = { open(HeldMessagePage.Actions) },
        onLongClickLabel = nativeString("Message actions"),
      ),
  ) { measurables, constraints ->
    val body = measurables.first().measure(constraints)
    val mark = measurables.getOrNull(1)?.measure(constraints.copy(minWidth = 0, minHeight = 0))
    // The mark overlaps the corner of a bubble, and hangs under a reply in a row that grows with the text size.
    val markRow = if (mark == null || user) 0 else (mark.height + (24.dp * fontScale).roundToPx()) / 2 - 8.dp.roundToPx()
    layout(maxOf(body.width, if (user) 0 else mark?.width ?: 0), body.height + markRow) {
      body.placeRelative(0, 0)
      if (user) {
        mark?.placeRelative(if (peer) body.width - 10.dp.roundToPx() else 10.dp.roundToPx() - mark.width, body.height + 6.dp.roundToPx() - mark.height)
      } else {
        mark?.placeRelative(-2.dp.roundToPx(), body.height - 6.dp.roundToPx())
      }
    }
  }
}

@Composable
private fun HeldMessageSheet(
  message: HeldMessage,
  firstPage: HeldMessagePage,
  onDismiss: () -> Unit,
) {
  var page by remember { mutableStateOf(firstPage) }
  val selection = remember { ChatTextSelection() }
  val back = { if (page == firstPage) onDismiss() else page = firstPage }
  val choose = { action: ChatMessageAction ->
    onDismiss()
    action.onClick()
  }

  ClawSheet(
    title =
      when (page) {
        HeldMessagePage.Actions -> nativeString("Message")
        HeldMessagePage.SelectText -> nativeString("Select text")
        HeldMessagePage.Details -> nativeString("Message details")
        HeldMessagePage.Reactions -> nativeString("Reactions")
      },
    onDismissRequest = onDismiss,
    onBack = back.takeIf { page != HeldMessagePage.Actions },
    footer = if (page == HeldMessagePage.SelectText) ({ ChatSelectedTextActions(selection, message.quotes, onDismiss) }) else null,
  ) {
    BackHandler(enabled = page != firstPage, onBack = back)
    when (page) {
      HeldMessagePage.Actions -> {
        ChatMessageExcerpt(message.author, message.preview, message.photo)
        message.actions.forEach { action -> ActionRow(action) { choose(action) } }
        if (message.actions.isNotEmpty() && message.moreActions.isNotEmpty()) {
          HorizontalDivider(Modifier.padding(horizontal = 12.dp, vertical = 10.dp), color = ClawTheme.colors.border)
        }
        message.moreActions.forEach { (action, next) -> ActionRow(action) { if (next == null) choose(action) else page = next } }
      }

      HeldMessagePage.SelectText -> {
        ChatSelectableText(remember(message.text) { if (message.isMarkdown) chatMarkdownReadableText(message.text) else message.text }, selection)
      }

      HeldMessagePage.Details -> {
        ChatMessageExcerpt(message.author, message.preview, message.photo)
        message.details?.let { ChatMessageDetailRows(it) }
      }

      HeldMessagePage.Reactions -> {
        ChatMessageExcerpt(message.author, message.preview, message.photo)
        message.reactions?.let { ChatReactionPicker(it, onDone = onDismiss) }
      }
    }
  }
}

@Composable
private fun ActionRow(
  action: ChatMessageAction,
  onClick: () -> Unit,
) {
  Row(
    modifier =
      Modifier
        .fillMaxWidth()
        .clip(RoundedCornerShape(ClawTheme.radii.card))
        .clickable(role = Role.Button, onClick = onClick)
        .heightIn(min = ClawTheme.spacing.touchTarget)
        .padding(horizontal = 16.dp, vertical = 10.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(16.dp),
  ) {
    ClawRowIcon(ImageVector.vectorResource(action.icon))
    Text(action.label, Modifier.weight(1f), style = ClawTheme.type.body, color = ClawTheme.colors.text)
  }
}
