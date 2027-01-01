package ai.openclaw.app.ui.chat

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatMentionCandidate
import ai.openclaw.app.chat.chatMentionQuery
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import kotlinx.coroutines.delay

/** People who match the name being typed. The previous matches stay until the next ones arrive. */
@Composable
internal fun rememberChatMentionCandidates(
  viewModel: MainViewModel,
  owner: ChatComposerOwner,
  drafts: ChatComposerTextDraftStore,
): List<ChatMentionCandidate> {
  var people by remember(owner) { mutableStateOf(emptyList<ChatMentionCandidate>()) }
  // Derived, so typing recomposes the chat only when the name being looked up changes.
  val query by remember(drafts, owner) { derivedStateOf { chatMentionQuery(drafts[owner], drafts.mentions(owner)) } }
  LaunchedEffect(owner, query) {
    val name = query
    if (name == null) {
      people = emptyList()
    } else {
      delay(120)
      people = viewModel.chatMentionCandidates(owner.sessionKey, name)
    }
  }
  return if (query == null) emptyList() else people
}
