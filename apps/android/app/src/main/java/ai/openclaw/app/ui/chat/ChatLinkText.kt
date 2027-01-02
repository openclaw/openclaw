package ai.openclaw.app.ui.chat

import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.copyTextWithConfirmation
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.waitForUpOrCancellation
import androidx.compose.foundation.text.InlineTextContent
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.PointerEventTimeoutCancellationException
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextAlign

/** Chat text whose links open on tap and copy their address when held. */
@Composable
internal fun ChatLinkText(
  text: AnnotatedString,
  style: TextStyle,
  color: Color,
  modifier: Modifier = Modifier,
  textAlign: TextAlign? = null,
  inlineContent: Map<String, InlineTextContent>,
  onTextLayout: (TextLayoutResult) -> Unit,
) {
  val context = LocalContext.current
  val haptics = LocalHapticFeedback.current
  val layout = remember { arrayOfNulls<TextLayoutResult>(1) }
  val holdLink =
    if (text.hasLinkAnnotations(0, text.length)) {
      // Streaming grows the paragraph under a held link, so the gesture reads the drawn text instead of restarting.
      Modifier.pointerInput(Unit) {
        awaitEachGesture {
          val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
          val url = layout[0]?.linkAt(down.position) ?: return@awaitEachGesture
          try {
            withTimeout(viewConfiguration.longPressTimeoutMillis) { waitForUpOrCancellation(PointerEventPass.Initial) }
          } catch (_: PointerEventTimeoutCancellationException) {
            haptics.performHapticFeedback(HapticFeedbackType.LongPress)
            context.copyTextWithConfirmation("OpenClaw link", url, nativeString("Link copied"))
            // Compose opens a held link on release unless the rest of the gesture is consumed.
            do {
              val event = awaitPointerEvent(PointerEventPass.Initial)
              event.changes.forEach { it.consume() }
            } while (event.changes.any { it.pressed })
          }
        }
      }
    } else {
      Modifier
    }
  Text(
    text = text,
    modifier = modifier.then(holdLink),
    color = color,
    style = style,
    textAlign = textAlign,
    inlineContent = inlineContent,
    onTextLayout = {
      layout[0] = it
      onTextLayout(it)
    },
  )
}

private fun TextLayoutResult.linkAt(position: Offset): String? =
  layoutInput.text
    .getLinkAnnotations(0, layoutInput.text.length)
    .firstOrNull { link -> (link.start until link.end).any { getBoundingBox(it).contains(position) } }
    ?.let { (it.item as? LinkAnnotation.Url)?.url }
