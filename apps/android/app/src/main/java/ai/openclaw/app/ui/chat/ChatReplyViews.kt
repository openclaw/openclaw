package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatMessageReply
import ai.openclaw.app.chat.ChatPeer
import ai.openclaw.app.chat.ChatReplyTarget
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.EaseOut
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.layout
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** Above the message field: who the draft answers, the way back to that message, and Cancel. */
@Composable
internal fun ChatReplyPill(
  target: ChatReplyTarget,
  onOpenOriginal: (() -> Unit)?,
  onCancel: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val label = nativeString("Replying to \$author", target.author)
  val description = nativeString("Replying to \$author. Go to original", target.author)
  val style = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium, lineHeight = 21.sp)
  Row(
    modifier =
      modifier
        .widthIn(max = 320.dp)
        .heightIn(min = 48.dp)
        .clip(CircleShape)
        .background(ClawTheme.colors.surface)
        .border(1.dp, ClawTheme.colors.hairline, CircleShape),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Row(
      modifier =
        Modifier
          .weight(1f, fill = false)
          .then(if (onOpenOriginal == null) Modifier else Modifier.clickable(role = Role.Button, onClick = onOpenOriginal).semantics { contentDescription = description })
          .heightIn(min = 48.dp)
          .padding(start = 14.dp, top = 4.dp, bottom = 4.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
      Icon(ImageVector.vectorResource(R.drawable.ic_symbol_reply), contentDescription = null, modifier = Modifier.size(18.dp), tint = ClawTheme.colors.textMuted)
      Text(label, Modifier.weight(1f, fill = false).widthIn(min = 56.dp), style = style, color = ClawTheme.colors.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
      if (target.excerpt) {
        Text(target.text, Modifier.weight(1f, fill = false), style = style, color = ClawTheme.colors.textMuted, maxLines = 1, overflow = TextOverflow.Ellipsis)
      }
    }
    ClawPlainIconButton(
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_close),
      contentDescription = nativeString("Cancel reply"),
      onClick = onCancel,
      iconSize = 18.dp,
      tint = ClawTheme.colors.textMuted,
    )
  }
}

/** Inside a sent bubble: the message it answers. */
@Composable
internal fun ChatReplyReference(
  reply: ChatMessageReply,
  agentName: String,
  onOpenOriginal: (String) -> Unit,
) {
  val author = reply.author?.takeIf(String::isNotBlank) ?: agentName
  val excerpt = reply.text?.let(::chatMarkdownExcerpt)?.takeIf(String::isNotEmpty)
  val description = nativeString("Go to original from \$author: \$text", author, excerpt.orEmpty())
  val onHold = LocalChatHoldMessage.current
  Box(
    Modifier.layout { measurable, constraints ->
      val placeable = measurable.measure(constraints)
      val rise = 3.dp.roundToPx()
      layout(placeable.width, placeable.height - rise + 2.dp.roundToPx()) { placeable.placeRelative(0, -rise) }
    },
  ) {
    Row(
      modifier =
        Modifier
          .combinedClickable(
            interactionSource = null,
            indication = null,
            role = Role.Button,
            onLongClickLabel = if (onHold == null) null else nativeString("Message actions"),
            onLongClick = onHold,
            onClick = { onOpenOriginal(reply.entryId) },
          ).semantics(mergeDescendants = true) { contentDescription = description }
          .heightIn(min = ClawTheme.spacing.touchTarget)
          .padding(vertical = 4.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
      Icon(ImageVector.vectorResource(R.drawable.ic_symbol_reply), contentDescription = null, modifier = Modifier.size(18.dp), tint = ClawTheme.colors.selectedTextMuted)
      Column(Modifier.weight(1f, fill = false)) {
        Text(author, style = ClawTheme.type.captionSmall.copy(fontWeight = FontWeight.Bold, lineHeight = 16.6.sp), color = ClawTheme.colors.selectedTextMuted, maxLines = 1, overflow = TextOverflow.Ellipsis)
        excerpt?.let {
          Text(it, style = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium, lineHeight = 19.3.sp), color = ClawTheme.colors.selectedText, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
      }
    }
  }
}

/** A request from outside the transcript to show an earlier message. Each tap is a new request. */
internal class ChatOriginalRequest(
  val entryId: String,
)

/** Uses the loaded original, so the agent keeps the name this chat shows and a reply recorded only by ID still has words. */
internal fun ChatMessageReply.withOriginal(
  messages: List<ChatMessage>,
  peers: Map<String, ChatPeer>,
): ChatMessageReply {
  val original = messages.firstOrNull { it.entryId == entryId } ?: return this
  val peer = peers[original.id]
  return copy(
    author =
      when {
        original.role != "user" -> null
        peer == null -> nativeString("You")
        else -> peer.name ?: author ?: nativeString("Unknown sender")
      },
    text = text ?: chatMessagePlainText(original.content),
  )
}

/** Lights up a message the person asked to go back to, then fades. */
@Composable
internal fun Modifier.foundMessage(
  found: Boolean,
  onShown: () -> Unit,
): Modifier {
  val light = remember { Animatable(0f) }
  val color = ClawTheme.colors.accentSoft
  LaunchedEffect(found) {
    if (found) {
      light.snapTo(1f)
      light.animateTo(0f, tween(durationMillis = 1_500, easing = EaseOut))
      onShown()
    }
  }
  return drawBehind { if (light.value > 0f) drawRoundRect(color, alpha = light.value, cornerRadius = CornerRadius(12.dp.toPx())) }
}
