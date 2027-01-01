package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.SkippedAttachment
import ai.openclaw.app.SkippedAttachmentReason
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.statusColors
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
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

private fun unreadableAttachmentsText(count: Int): String = if (count == 1) nativeString("Couldn’t read the file") else nativeString("Couldn’t read \$count files", count)

@Composable
internal fun ChatShareNotices(
  skipped: List<SkippedAttachment>,
  attachments: List<PendingAttachment>,
  hasDraft: Boolean,
  onRetry: (String) -> Unit,
  onDismiss: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val preparing = attachments.any { it.preparation == AttachmentPreparation.Preparing }
  val unreadable = attachments.filter { it.preparation == AttachmentPreparation.Failed }
  if (!preparing && unreadable.isEmpty() && skipped.isEmpty()) return
  val strip = Modifier.border(1.dp, ClawTheme.colors.hairline, RoundedCornerShape(ClawTheme.radii.card))
  Column(modifier.fillMaxWidth().padding(top = 4.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
    if (preparing) {
      ClawStatusStrip(nativeString("Preparing attachments"), strip)
    } else if (unreadable.isNotEmpty()) {
      ClawStatusStrip(
        text = unreadableAttachmentsText(unreadable.size),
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
  }
}

@Composable
internal fun ChatShareDestination(
  agentName: String?,
  chatTitle: String,
  skipped: List<SkippedAttachment>,
  attachments: List<PendingAttachment>,
  onOpenDetails: (() -> Unit)?,
) {
  val destination = if (agentName == null) nativeString("To \$chat", chatTitle) else nativeString("To \$agent · \$chat", agentName, chatTitle)
  val unreadable = attachments.count { it.preparation == AttachmentPreparation.Failed }
  val notice =
    buildList {
      if (unreadable > 0) add(unreadableAttachmentsText(unreadable))
      addAll(skippedAttachmentLines(skipped))
    }.joinToString(" · ")
  val padding = Modifier.fillMaxWidth().padding(start = 18.dp, top = 4.dp, end = 18.dp, bottom = 2.dp)
  if (onOpenDetails == null || notice.isEmpty()) {
    Text(destination, padding, style = ClawTheme.type.label, color = ClawTheme.colors.textMuted)
    return
  }
  BoxWithConstraints(padding) {
    val destinationWidth = maxWidth * 0.4f
    Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
      Text(
        text = destination,
        modifier = Modifier.widthIn(max = destinationWidth),
        style = ClawTheme.type.label,
        color = ClawTheme.colors.textMuted,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
      )
      Row(
        modifier =
          Modifier
            .weight(1f)
            .clickable(onClickLabel = nativeString("Details"), onClick = onOpenDetails)
            .semantics { liveRegion = LiveRegionMode.Polite },
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        Icon(
          ImageVector.vectorResource(if (unreadable > 0) R.drawable.ic_symbol_error_outline else R.drawable.ic_symbol_info),
          contentDescription = null,
          modifier = Modifier.size(16.dp),
          tint = if (unreadable > 0) ClawTheme.colors.statusColors(ClawStatus.Danger, neutral = ClawTheme.colors.text).first else ClawTheme.colors.text,
        )
        Text(notice, style = ClawTheme.type.label, color = ClawTheme.colors.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
      }
    }
  }
}
