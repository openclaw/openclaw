package ai.openclaw.app.ui.chat

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.ChatSuggestion
import ai.openclaw.app.chat.ChatSuggestionResolution
import ai.openclaw.app.chat.ChatSuggestionsState
import ai.openclaw.app.chat.canDecideSuggestions
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawActionButton
import ai.openclaw.app.ui.design.ClawPersonMark
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import androidx.annotation.DrawableRes
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.unit.dp

/** The oldest suggestion waiting for a decision, or nothing for someone who cannot decide. */
@Composable
internal fun rememberChatSuggestion(
  viewModel: MainViewModel,
  session: ChatSessionEntry?,
  owner: ChatComposerOwner,
  connected: Boolean,
  busy: Boolean,
): (@Composable () -> Unit)? {
  val state by viewModel.chatSuggestions.collectAsState()
  var reviewed by rememberSaveable(session?.sessionId) { mutableStateOf<String?>(null) }
  LaunchedEffect(session?.sessionId, connected) { viewModel.showChatSuggestions() }
  if (session?.canDecideSuggestions() != true || state.sessionId != session.sessionId || !viewModel.canResolveChatSuggestions()) return null
  state.pending.firstOrNull { it.id == reviewed }?.let { suggestion ->
    ChatSuggestionSheet(
      suggestion = suggestion,
      state = state,
      busy = busy,
      enabled = connected,
      onResolve = { viewModel.resolveChatSuggestion(suggestion, it, owner) },
      onDismiss = { reviewed = null },
    )
  }
  val next = state.pending.firstOrNull() ?: return null
  return { ChatSuggestionPill(next) { reviewed = next.id } }
}

@Composable
internal fun ChatSuggestionPill(
  suggestion: ChatSuggestion,
  onClick: () -> Unit,
) {
  ChatActivityPill(onClick) {
    ClawPersonMark(suggestion.authorName, 20.dp)
    ChatActivityPillLabel(nativeString("\$name’s suggestion", suggestion.authorName))
    ChatActivityPillDetail(nativeString("· Awaiting approval"))
  }
}

/** The owner decides once. Editing adds to the draft and never replaces it. */
@Composable
internal fun ChatSuggestionSheet(
  suggestion: ChatSuggestion,
  state: ChatSuggestionsState,
  busy: Boolean,
  enabled: Boolean,
  onResolve: (ChatSuggestionResolution) -> Unit,
  onDismiss: () -> Unit,
) {
  val ready = enabled && state.deciding == null
  ClawSheet(
    title = nativeString("Suggestion"),
    onDismissRequest = onDismiss,
    footer = {
      ClawTextButton(nativeString("Dismiss"), { onResolve(ChatSuggestionResolution.Dismiss) }, enabled = ready)
      ClawPrimaryButton(
        text = if (busy) nativeString("Queue") else nativeString("Send"),
        onClick = { onResolve(if (busy) ChatSuggestionResolution.Queue else ChatSuggestionResolution.Send) },
        enabled = ready,
        icon = symbol(if (busy) R.drawable.ic_symbol_schedule else R.drawable.ic_symbol_arrow_upward),
      )
    },
  ) {
    ClawRow(title = suggestion.authorName, horizontalPadding = 16.dp, leading = { ClawPersonMark(suggestion.authorName, 36.dp) })
    Text(suggestion.text, Modifier.padding(start = 16.dp, top = 8.dp, end = 16.dp, bottom = 12.dp), style = ClawTheme.type.body)
    ClawRow(
      title = nativeString("Edit in composer"),
      icon = symbol(R.drawable.ic_symbol_edit),
      enabled = ready,
      horizontalPadding = 16.dp,
      onClick = { onResolve(ChatSuggestionResolution.Edit) },
    )
    if (state.failed) {
      ClawStatusStrip(
        nativeString("Couldn’t update the suggestion. Try again."),
        Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
        icon = symbol(R.drawable.ic_symbol_error),
        status = ClawStatus.Danger,
      )
    }
  }
}

/** A command waiting for someone else. A person who cannot send here cannot decide it either. */
@Composable
internal fun ChatApprovalWaitingRow(
  command: String,
  ownerName: String?,
) = ClawRow(
  title = command,
  detail = ownerName?.let { nativeString("Waiting for \$name’s approval", it) } ?: nativeString("Waiting for the owner’s approval"),
  icon = symbol(R.drawable.ic_symbol_terminal),
  horizontalPadding = 18.dp,
)

/** The message field of someone who can only suggest. It has no way to send a message. */
@Composable
internal fun ChatSuggestionComposer(
  draft: String,
  ownerName: String?,
  waiting: ChatSuggestion?,
  state: ChatSuggestionsState,
  connected: Boolean,
  onDraftChange: (String) -> Unit,
  onSuggest: () -> Unit,
) {
  Column(Modifier.fillMaxWidth().padding(horizontal = 10.dp)) {
    when {
      state.failed -> {
        ClawStatusStrip(nativeString("Couldn’t send the suggestion. Your text is still here."), Modifier.padding(bottom = 4.dp), icon = symbol(R.drawable.ic_symbol_error), status = ClawStatus.Danger)
      }

      waiting != null -> {
        ClawRow(title = nativeString("Waiting for the owner"), detail = waiting.text, icon = symbol(R.drawable.ic_symbol_schedule), horizontalPadding = 8.dp)
      }

      else -> {
        Text(
          ownerName?.let { nativeString("Suggest a message to \$name", it) } ?: nativeString("Suggest a message to the owner"),
          Modifier.padding(start = 8.dp, top = 4.dp, end = 8.dp, bottom = 8.dp),
          style = ClawTheme.type.label.copy(fontWeight = FontWeight.Normal),
          color = ClawTheme.colors.textMuted,
        )
      }
    }
    Surface(
      shape = RoundedCornerShape(ClawTheme.radii.editor),
      color = ClawTheme.colors.surface,
      contentColor = ClawTheme.colors.text,
      border = BorderStroke(1.dp, ClawTheme.colors.hairline),
      shadowElevation = 1.dp,
    ) {
      Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(start = 16.dp, top = 4.dp, end = 4.dp, bottom = 4.dp), verticalAlignment = Alignment.Bottom) {
        val label = nativeString("Suggestion")
        BasicTextField(
          value = draft,
          onValueChange = onDraftChange,
          modifier = Modifier.weight(1f).semantics { contentDescription = label },
          textStyle = ClawTheme.type.body.copy(color = ClawTheme.colors.text, fontWeight = FontWeight.Normal),
          cursorBrush = SolidColor(ClawTheme.colors.accent),
          keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
          maxLines = 5,
          decorationBox = { field ->
            Box(Modifier.heightIn(min = 48.dp).padding(vertical = 12.dp), contentAlignment = Alignment.CenterStart) {
              if (draft.isEmpty()) Text(label, style = ClawTheme.type.body.copy(fontWeight = FontWeight.Normal), color = ClawTheme.colors.textMuted)
              field()
            }
          },
        )
        ClawActionButton(
          symbol(R.drawable.ic_symbol_arrow_upward),
          nativeString("Send suggestion"),
          onSuggest,
          enabled = connected && draft.isNotBlank() && !state.sending,
          loading = state.sending,
        )
      }
    }
  }
}

@Composable
private fun symbol(
  @DrawableRes id: Int,
): ImageVector = ImageVector.vectorResource(id)
