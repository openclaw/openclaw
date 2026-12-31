package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.SkippedAttachment
import ai.openclaw.app.SkippedAttachmentReason
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

internal data class ChatShareReview(
  val skipped: List<SkippedAttachment> = emptyList(),
)

internal class ChatShareReviewStore {
  private val state = MutableStateFlow<Map<ChatComposerOwner, ChatShareReview>>(emptyMap())
  val reviews: StateFlow<Map<ChatComposerOwner, ChatShareReview>> = state.asStateFlow()

  fun add(
    owner: ChatComposerOwner,
    skipped: List<SkippedAttachment>,
  ) {
    state.value += owner to ChatShareReview(state.value[owner]?.skipped.orEmpty() + skipped)
  }

  fun migrateMatching(
    to: ChatComposerOwner,
    mainSessionKey: String,
  ): Set<ChatComposerOwner> {
    val sources = state.value.keys.filterTo(linkedSetOf()) { shouldMigrateComposerDraft(it, to, mainSessionKey) }
    for (source in sources) {
      val moved = state.value.getValue(source)
      state.value -= source
      add(to, moved.skipped)
    }
    return sources
  }

  fun removeOwners(matches: (ChatComposerOwner) -> Boolean) {
    state.value = state.value.filterKeys { !matches(it) }
  }
}

internal fun skippedAttachmentLines(skipped: List<SkippedAttachment>): List<String> =
  skipped.groupBy(SkippedAttachment::reason).flatMap { (reason, items) ->
    val names = items.mapNotNull(SkippedAttachment::displayName)
    val unnamed = items.size - names.size
    buildList {
      if (names.isNotEmpty()) add(skippedAttachmentLine(names.joinToString(", "), reason))
      if (unnamed > 0) add(skippedAttachmentLine(if (unnamed == 1) nativeString("1 file") else nativeString("\$count files", unnamed), reason))
    }
  }

private fun skippedAttachmentLine(
  files: String,
  reason: SkippedAttachmentReason,
): String =
  when (reason) {
    SkippedAttachmentReason.UnsupportedType -> nativeString("Skipped \$files · Unsupported file type", files)
    SkippedAttachmentReason.TooLarge -> nativeString("Skipped \$files · Too large", files)
    SkippedAttachmentReason.TooMany -> nativeString("Skipped \$files · Up to \$limit attachments", files, CHAT_COMPOSER_MAX_ATTACHMENTS)
    SkippedAttachmentReason.AccessEnded -> nativeString("Skipped \$files · Access ended. Share again.", files)
  }

@Composable
internal fun ChatShareReviewContent(
  agentName: String?,
  chatTitle: String,
  skipped: List<SkippedAttachment>,
  attachments: List<PendingAttachment>,
  hasDraft: Boolean,
  compact: Boolean,
  onRetry: (String) -> Unit,
  onDismiss: () -> Unit,
) {
  if (!hasDraft && skipped.isEmpty()) return
  val unreadable = attachments.filter { it.preparation == AttachmentPreparation.Failed }
  val strip =
    Modifier
      .padding(horizontal = 10.dp, vertical = 4.dp)
      .border(1.dp, ClawTheme.colors.hairline, RoundedCornerShape(ClawTheme.radii.card))
  val bounds = if (compact) Modifier.heightIn(max = 48.dp).verticalScroll(rememberScrollState()) else Modifier
  Column(Modifier.fillMaxWidth().then(bounds)) {
    if (attachments.any { it.preparation == AttachmentPreparation.Preparing }) {
      ClawStatusStrip(nativeString("Preparing attachments"), strip)
    } else if (unreadable.isNotEmpty()) {
      ClawStatusStrip(
        text = if (unreadable.size == 1) nativeString("Couldn’t read the file") else nativeString("Couldn’t read \$count files", unreadable.size),
        modifier = strip,
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_error_outline),
        status = ClawStatus.Danger,
        actionLabel = nativeString("Try again"),
        onAction = { unreadable.forEach { onRetry(it.id) } },
      )
    }
    if (skipped.isNotEmpty()) {
      ClawStatusStrip(
        text = skippedAttachmentLines(skipped).joinToString("\n"),
        modifier = strip,
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_info),
        actionLabel = if (hasDraft) null else nativeString("Dismiss"),
        onAction = onDismiss,
      )
    }
    Text(
      text = if (agentName == null) nativeString("To \$chat", chatTitle) else nativeString("To \$agent · \$chat", agentName, chatTitle),
      modifier = Modifier.fillMaxWidth().padding(start = 18.dp, top = 4.dp, end = 18.dp, bottom = 2.dp),
      style = ClawTheme.type.label,
      color = ClawTheme.colors.textMuted,
    )
  }
}
