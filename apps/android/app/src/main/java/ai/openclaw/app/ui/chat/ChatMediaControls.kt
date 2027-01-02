package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.gateway.GatewayMediaKind
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.AppModalBottomSheet
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawSheetHandle
import ai.openclaw.app.ui.design.ClawSheetHeader
import ai.openclaw.app.ui.design.ClawSpinner
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.TABULAR_TEXT_FEATURES
import android.view.LayoutInflater
import android.widget.FrameLayout
import androidx.annotation.OptIn
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Slider
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.ui.PlayerView

internal val ChatMediaStage = Color(0xFF121315)

private val WAVE_HEIGHTS = intArrayOf(6, 10, 18, 24, 16, 10, 6, 12, 19, 26, 18, 9, 6, 14, 17, 9, 6, 4, 12, 24, 18, 8, 6, 12, 18, 10, 6, 4, 8, 12, 6)

internal class ChatMediaControlsState(
  val kind: GatewayMediaKind,
  val loadingLabel: String?,
  val isPlaying: Boolean,
  val positionMs: Long,
  val durationMs: Long,
  val seekEnabled: Boolean,
  val onToggle: () -> Unit,
  val onSeek: (Long) -> Unit,
)

@Composable
internal fun ChatAudioPlayer(state: ChatMediaControlsState) {
  Surface(
    modifier = Modifier.width(232.dp),
    shape = RoundedCornerShape(14.dp),
    color = ClawTheme.colors.surface,
    contentColor = ClawTheme.colors.text,
  ) {
    Row(
      modifier = Modifier.heightIn(min = 52.dp).padding(top = 2.dp, end = 10.dp, bottom = 2.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
      ChatMediaPlayButton(state, ClawTheme.colors.text)
      ChatMediaSeekBar(state, Modifier.weight(1f))
      ChatMediaTime(state, ClawTheme.colors.textMuted)
    }
  }
}

@Composable
internal fun ChatVideoPlayer(
  state: ChatMediaControlsState,
  title: String,
  player: ExoPlayer?,
  poster: ChatVideoPoster?,
  expanded: Boolean,
  onExpandedChange: (Boolean) -> Unit,
) {
  Surface(modifier = Modifier.fillMaxWidth(), shape = RoundedCornerShape(18.dp), color = ChatMediaStage, contentColor = Color.White) {
    Column {
      ChatVideoFrame(title, player.takeUnless { expanded }, poster, Modifier.fillMaxWidth().aspectRatio(16f / 9f))
      ChatVideoControls(state, expanded = false) { onExpandedChange(true) }
    }
  }
  if (expanded) ChatVideoFullScreen(state, title, player, poster) { onExpandedChange(false) }
}

@Composable
private fun ChatVideoFullScreen(
  state: ChatMediaControlsState,
  title: String,
  player: ExoPlayer?,
  poster: ChatVideoPoster?,
  onDismiss: () -> Unit,
) {
  ChatMediaSheet(title, onDismiss) {
    Column(Modifier.fillMaxWidth().weight(1f).background(ChatMediaStage)) {
      ChatVideoFrame(title, player, poster, Modifier.fillMaxWidth().weight(1f).heightIn(min = 96.dp))
      ChatVideoControls(state, expanded = true, onToggleExpanded = onDismiss)
    }
  }
}

@kotlin.OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ChatMediaSheet(
  title: String,
  onDismiss: () -> Unit,
  content: @Composable ColumnScope.() -> Unit,
) {
  val focusManager = LocalFocusManager.current
  LaunchedEffect(focusManager) { focusManager.clearFocus() }
  AppModalBottomSheet(
    onDismissRequest = onDismiss,
    sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
    containerColor = ClawTheme.colors.surfaceRaised,
    contentColor = ClawTheme.colors.text,
    shape = RoundedCornerShape(topStart = ClawTheme.radii.sheet, topEnd = ClawTheme.radii.sheet),
    dragHandle = { ClawSheetHandle() },
  ) {
    ClawSheetHeader(title, onClose = onDismiss, onBack = onDismiss)
    Column(Modifier.fillMaxWidth().weight(1f).padding(bottom = 12.dp), content = content)
  }
}

@OptIn(UnstableApi::class)
@Composable
private fun ChatVideoFrame(
  title: String,
  player: ExoPlayer?,
  poster: ChatVideoPoster?,
  modifier: Modifier,
) {
  Box(modifier.semantics { contentDescription = title }, contentAlignment = Alignment.Center) {
    poster?.let { Image(it.frame, contentDescription = null, modifier = Modifier.matchParentSize(), contentScale = ContentScale.Fit) }
    if (player != null) {
      AndroidView(
        factory = { LayoutInflater.from(it).inflate(R.layout.chat_video_player, FrameLayout(it), false) as PlayerView },
        update = { it.player = player },
        onRelease = { it.player = null },
        modifier = Modifier.matchParentSize(),
      )
    }
  }
}

@Composable
private fun ChatVideoControls(
  state: ChatMediaControlsState,
  expanded: Boolean,
  onToggleExpanded: () -> Unit,
) {
  Row(
    modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(4.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(6.dp),
  ) {
    ChatMediaPlayButton(state, Color.White)
    ChatMediaSeekBar(state, Modifier.weight(1f))
    ChatMediaTime(state, Color.White)
    ClawPlainIconButton(
      icon = ImageVector.vectorResource(if (expanded) R.drawable.ic_symbol_fullscreen_exit else R.drawable.ic_symbol_fullscreen),
      contentDescription = if (expanded) nativeString("Exit full screen") else nativeString("Expand video"),
      onClick = onToggleExpanded,
      tint = Color.White,
    )
  }
}

@Composable
private fun ChatMediaPlayButton(
  state: ChatMediaControlsState,
  tint: Color,
) {
  if (state.loadingLabel != null) {
    Box(Modifier.size(ClawTheme.spacing.touchTarget), contentAlignment = Alignment.Center) { ClawSpinner(state.loadingLabel, color = tint) }
    return
  }
  val audio = state.kind == GatewayMediaKind.Audio
  ClawPlainIconButton(
    icon = ImageVector.vectorResource(if (state.isPlaying) R.drawable.ic_symbol_pause else R.drawable.ic_symbol_play_arrow),
    contentDescription =
      when {
        state.isPlaying && audio -> nativeString("Pause audio")
        state.isPlaying -> nativeString("Pause video")
        audio -> nativeString("Play audio")
        else -> nativeString("Play video")
      },
    onClick = state.onToggle,
    iconSize = if (audio) 22.dp else ClawTheme.spacing.icon,
    tint = tint,
  )
}

@Composable
private fun ChatMediaTime(
  state: ChatMediaControlsState,
  color: Color,
) {
  // The Gateway does not always know the length, and 0:00 would look like an empty clip.
  if (state.durationMs <= 0L && state.positionMs <= 0L) return
  val shownMs = if (state.durationMs > 0L) (state.durationMs - state.positionMs).coerceAtLeast(0L) + 999L else state.positionMs
  val base = if (state.kind == GatewayMediaKind.Audio) ClawTheme.type.captionSmall else ClawTheme.type.caption.copy(fontSize = ClawTheme.type.label.fontSize, lineHeight = ClawTheme.type.label.lineHeight)
  Text(
    text = formatVoiceNoteDuration(shownMs),
    modifier = Modifier.padding(horizontal = 3.dp),
    style = base.copy(fontFeatureSettings = TABULAR_TEXT_FEATURES),
    color = color,
    maxLines = 1,
  )
}

@kotlin.OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ChatMediaSeekBar(
  state: ChatMediaControlsState,
  modifier: Modifier,
) {
  val audio = state.kind == GatewayMediaKind.Audio
  val label = if (audio) nativeString("Audio position") else nativeString("Video position")
  val length = state.durationMs.coerceAtLeast(1L).toFloat()
  val position = state.positionMs.toFloat().coerceIn(0f, length)
  val thumbColor = if (audio) ClawTheme.colors.text else Color.White
  val trackColor = if (audio) ClawTheme.colors.textMuted else Color.White
  Slider(
    value = position,
    onValueChange = { state.onSeek(it.toLong()) },
    valueRange = 0f..length,
    enabled = state.seekEnabled,
    modifier = modifier.height(ClawTheme.spacing.touchTarget).semantics { contentDescription = label },
    thumb = {
      if (audio) {
        Box(Modifier.size(width = 5.dp, height = 30.dp).background(thumbColor, RoundedCornerShape(4.dp)))
      } else {
        Box(Modifier.size(16.dp).background(thumbColor, CircleShape))
      }
    },
    track = {
      Canvas(Modifier.fillMaxWidth().height(32.dp)) {
        val played = position / length
        if (audio) drawWave(played, trackColor, overhang = 2.5.dp.toPx()) else drawVideoTrack(played, trackColor, overhang = 8.dp.toPx())
      }
    },
  )
}

private fun DrawScope.drawWave(
  played: Float,
  color: Color,
  overhang: Float,
) {
  val width = size.width + overhang * 2
  val step = width / WAVE_HEIGHTS.size
  val bar = minOf(3.dp.toPx(), (step - 1.dp.toPx()).coerceAtLeast(1f))

  fun bars(color: Color) =
    WAVE_HEIGHTS.forEachIndexed { index, value ->
      val height = value.dp.toPx()
      drawRoundRect(color, Offset(step * index + (step - bar) / 2 - overhang, (size.height - height) / 2), Size(bar, height), CornerRadius(bar / 2))
    }

  val edge = width * played - overhang
  clipRect(left = -overhang, right = edge) { bars(color) }
  clipRect(left = edge, right = size.width + overhang) { bars(color.copy(alpha = color.alpha * 0.4f)) }
}

private fun DrawScope.drawVideoTrack(
  played: Float,
  color: Color,
  overhang: Float,
) {
  val height = 4.dp.toPx()
  val top = (size.height - height) / 2
  val radius = CornerRadius(height / 2)
  drawRoundRect(color.copy(alpha = 0.3f), Offset(-overhang, top), Size(size.width + overhang * 2, height), radius)
  drawRoundRect(color, Offset(-overhang, top), Size(overhang + size.width * played, height), radius)
}

@Composable
internal fun ChatMediaUnavailable(
  kind: GatewayMediaKind,
  onRetry: () -> Unit,
) {
  val audio = kind == GatewayMediaKind.Audio
  ClawStatusStrip(
    text = if (audio) nativeString("Audio unavailable") else nativeString("Video unavailable"),
    modifier = Modifier.padding(vertical = 4.dp),
    icon = ImageVector.vectorResource(if (audio) R.drawable.ic_symbol_volume_off else R.drawable.ic_symbol_videocam_off),
    inline = true,
    actionLabel = nativeString("Retry"),
    onAction = onRetry,
  )
}
