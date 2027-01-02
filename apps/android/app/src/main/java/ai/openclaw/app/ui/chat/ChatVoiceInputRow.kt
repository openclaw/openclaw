package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawActionButton
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.TABULAR_TEXT_FEATURES
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.layout
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

private val levelShape = intArrayOf(6, 9, 15, 21, 17, 9, 4, 10, 16, 23, 12, 6, 9, 17, 11, 5, 3, 7, 15, 24, 16, 10, 7, 12, 18, 13, 5, 3, 6, 9, 11, 6)

/** Keep, discard or send what was just said; the draft that was already there is never at stake. */
@Composable
internal fun ChatDictationRow(
  state: ChatDictationState,
  level: Float,
  sending: Boolean,
  sendEnabled: Boolean,
  onCancel: () -> Unit,
  onFinish: () -> Unit,
  onSend: () -> Unit,
) {
  val status =
    when (state) {
      ChatDictationState.Starting -> nativeString("Starting dictation…")
      ChatDictationState.Transcribing -> nativeString("Transcribing…")
      else -> nativeString("Listening…")
    }
  CaptureRow {
    ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_close), nativeString("Cancel dictation"), onCancel, iconSize = 22.dp)
    VoiceLevel(level, status, Modifier.weight(1f))
    ClawPlainIconButton(
      ImageVector.vectorResource(R.drawable.ic_symbol_check),
      nativeString("Finish dictation"),
      onFinish,
      enabled = state is ChatDictationState.Listening && !sending,
      iconSize = 22.dp,
    )
    ClawActionButton(
      ImageVector.vectorResource(R.drawable.ic_symbol_arrow_upward),
      nativeString("Send message"),
      onSend,
      enabled = sendEnabled && !sending,
      loading = sending,
    )
  }
}

/** A recording leaves on its own; text and files stay in the draft. */
@Composable
internal fun ChatVoiceNoteRow(
  elapsedMs: Long,
  level: Float,
  preparing: Boolean,
  onCancel: () -> Unit,
  onSend: () -> Unit,
) {
  CaptureRow {
    ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_close), nativeString("Cancel voice note"), onCancel, iconSize = 22.dp)
    val blink by rememberInfiniteTransition().animateFloat(
      initialValue = 1f,
      targetValue = 0.35f,
      animationSpec = infiniteRepeatable(tween(800, easing = CubicBezierEasing(0.42f, 0f, 0.58f, 1f)), RepeatMode.Reverse),
    )
    Box(
      Modifier
        .pullStart(4.dp)
        .alpha(blink)
        .size(8.dp)
        .background(ClawTheme.colors.danger, CircleShape),
    )
    VoiceLevel(level, if (preparing) nativeString("Preparing voice note…") else nativeString("Recording voice note"), Modifier.weight(1f))
    Text(
      text = formatVoiceNoteDuration(elapsedMs),
      modifier = Modifier.padding(horizontal = 2.dp),
      style = ClawTheme.type.label.copy(fontWeight = FontWeight.Normal, fontFeatureSettings = TABULAR_TEXT_FEATURES),
      color = ClawTheme.colors.textMuted,
      maxLines = 1,
    )
    ClawActionButton(
      ImageVector.vectorResource(R.drawable.ic_symbol_arrow_upward),
      nativeString("Send voice note"),
      onSend,
      enabled = !preparing,
      loading = preparing,
    )
  }
}

private fun Modifier.pullStart(distance: Dp): Modifier =
  layout { measurable, constraints ->
    val placeable = measurable.measure(constraints)
    val pull = distance.roundToPx()
    layout(placeable.width - pull, placeable.height) { placeable.placeRelative(-pull, 0) }
  }

@Composable
private fun CaptureRow(content: @Composable androidx.compose.foundation.layout.RowScope.() -> Unit) {
  Row(
    Modifier.fillMaxWidth().heightIn(min = 52.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(8.dp),
    content = content,
  )
}

@Composable
private fun VoiceLevel(
  level: Float,
  status: String,
  modifier: Modifier,
) {
  val ink =
    ClawTheme.colors.text
      .copy(alpha = 0.58f)
      .compositeOver(ClawTheme.colors.surface)
  Canvas(
    modifier.height(32.dp).semantics {
      contentDescription = status
      liveRegion = LiveRegionMode.Polite
    },
  ) {
    // The outline of a voice, scaled by what the microphone hears.
    val strength = 0.35f + 0.65f * level.coerceIn(0f, 1f)
    val slot = size.width / levelShape.size
    val bar = minOf(3.dp.toPx(), slot - 1.dp.toPx()).coerceAtLeast(1f)
    levelShape.forEachIndexed { index, shape ->
      val height = maxOf(3.dp.toPx(), shape.dp.toPx() * strength)
      drawRoundRect(
        color = ink,
        topLeft = Offset(slot * index + (slot - bar) / 2, (size.height - height) / 2),
        size = Size(bar, height),
        cornerRadius = CornerRadius(4.dp.toPx()),
      )
    }
  }
}

/** Every way to speak from the composer. Unavailable ways are left out. */
@Composable
internal fun ChatVoiceOptionsSheet(
  onDictate: (() -> Unit)?,
  onRecordVoiceNote: (() -> Unit)?,
  onStartTalk: (() -> Unit)?,
  onDismiss: () -> Unit,
) {
  ClawSheet(title = nativeString("Voice"), onDismissRequest = onDismiss) {
    onDictate?.let { VoiceOption(R.drawable.ic_symbol_mic_none, nativeString("Dictate"), it, onDismiss) }
    onRecordVoiceNote?.let { VoiceOption(R.drawable.ic_symbol_graphic_eq, voiceNoteRecordLabel(), it, onDismiss) }
    onStartTalk?.let { VoiceOption(R.drawable.ic_symbol_call, nativeString("Start Talk"), it, onDismiss) }
  }
}

@Composable
private fun VoiceOption(
  icon: Int,
  title: String,
  onSelect: () -> Unit,
  onDismiss: () -> Unit,
) {
  ClawRow(
    title,
    icon = ImageVector.vectorResource(icon),
    horizontalPadding = 16.dp,
    onClick = {
      onDismiss()
      onSelect()
    },
  )
}
