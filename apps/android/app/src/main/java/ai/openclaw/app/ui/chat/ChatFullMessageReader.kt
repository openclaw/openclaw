package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatFullMessageState
import ai.openclaw.app.chat.ChatFullMessageUnavailable
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawFooter
import ai.openclaw.app.ui.design.ClawLoadingState
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawReaderSheet
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import org.commonmark.node.Heading

/** The whole reply on its own, with Copy and Select text acting on all of it. */
@Composable
internal fun ChatFullMessageReader(
  state: ChatFullMessageState,
  quotes: ChatPassageQuotes,
  onRetry: () -> Unit,
  onDismiss: () -> Unit,
) {
  val context = LocalContext.current
  val text = (state as? ChatFullMessageState.Loaded)?.content?.let(::chatMessagePlainText)
  var selecting by remember { mutableStateOf(false) }
  val close by rememberUpdatedState(onDismiss)
  val conversation = LocalChatReaders.current
  // Quoting code from here goes back to the draft, so both sheets close.
  val readers =
    remember(conversation) {
      ChatReaders(
        conversation?.quote?.let { quote ->
          { passage ->
            quote(passage)
            close()
          }
        },
      )
    }
  ClawReaderSheet(
    title = nativeString("Full message"),
    onDismissRequest = onDismiss,
    footer =
      text?.let {
        {
          ClawFooter {
            ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_content_copy), nativeString("Copy message"), { copyChatText(context, text) })
            ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_text_select_start), nativeString("Select text"), { selecting = true })
          }
        }
      },
  ) {
    when (state) {
      is ChatFullMessageState.Loaded -> {
        Column(
          Modifier
            .weight(1f)
            .fillMaxWidth()
            .verticalScroll(rememberScrollState())
            .padding(start = 20.dp, top = 8.dp, end = 20.dp, bottom = 44.dp),
        ) {
          CompositionLocalProvider(LocalChatReaders provides readers) {
            ChatMarkdown(text = text.orEmpty(), textColor = ClawTheme.colors.text, bodyStyle = ClawTheme.type.body.copy(lineHeight = 23.7.sp))
          }
        }
      }

      ChatFullMessageState.Loading -> {
        ClawLoadingState(nativeString("Loading full message…"))
      }

      ChatFullMessageState.Failed -> {
        ClawEmptyState(
          title = nativeString("The full message could not be loaded."),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_error_outline),
          status = ClawStatus.Danger,
          action = { ClawSecondaryButton(nativeString("Retry"), onRetry) },
        )
      }

      is ChatFullMessageState.Unavailable -> {
        ClawEmptyState(
          title =
            when (state.reason) {
              ChatFullMessageUnavailable.GatewayUpdate -> nativeString("Update the Gateway to load the full message.")
              ChatFullMessageUnavailable.Disconnected -> nativeString("Reconnect to load the full message.")
              ChatFullMessageUnavailable.NotFound -> nativeString("The full message is no longer available.")
              ChatFullMessageUnavailable.TooLarge -> nativeString("The full message is too large to display.")
            },
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_article),
        )
      }
    }
  }
  readers.Sheet()
  if (selecting && text != null) ChatSelectTextSheet(remember(text) { chatMarkdownReadableText(text) }, quotes, onBack = { selecting = false }, onDismiss = onDismiss)
}

/** Shorter replies always show in full. */
private const val LONG_REPLY_CHARS = 6_000
private const val PREVIEW_CHARS = 320
private const val PREVIEW_MAX_CHARS = 1_400

internal fun isLongChatReply(content: List<ChatMessageContent>): Boolean = chatMessagePlainText(content).length > LONG_REPLY_CHARS

/** A reply the Gateway cut short folds when the chat opens on it. One that is only long stays open while it is the newest. */
internal fun isFoldedReply(
  message: ChatMessage,
  long: Boolean,
  newestAtOpening: Long?,
): Boolean {
  val sent = message.timestampMs ?: return false
  val newest = newestAtOpening ?: return false
  return (message.canReadFullMessage && sent <= newest) || (long && sent < newest)
}

/** The opening blocks of a long reply. It ends between blocks, or between words when the first block is itself long. */
internal fun chatReplyPreview(text: String): String {
  val head = text.take(PREVIEW_MAX_CHARS)
  val lineEnds = head.indices.filter { head[it] == '\n' }
  var end = 0
  for (block in markdownSiblings(parseChatMarkdownWithSourceSpans(head).firstChild)) {
    val lastLine = block.sourceSpans.lastOrNull()?.lineIndex ?: continue
    // A block that reaches the cut may continue past it.
    val blockEnd = lineEnds.getOrNull(lastLine) ?: if (head.length == text.length) head.length else break
    end = blockEnd
    if (end >= PREVIEW_CHARS && block !is Heading) break
  }
  if (end == 0) end = head.lastIndexOfAny(charArrayOf(' ', '\n')).takeIf { it > 0 } ?: head.length
  return head.substring(0, end).trimEnd()
}
