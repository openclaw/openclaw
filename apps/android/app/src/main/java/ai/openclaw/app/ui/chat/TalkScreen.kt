package ai.openclaw.app.ui.chat

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.VoiceFooter
import ai.openclaw.app.ui.VoiceNotice
import ai.openclaw.app.ui.VoicePage
import ai.openclaw.app.ui.design.ClawAgentAvatar
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawSpinner
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.VoiceWaveBars
import ai.openclaw.app.ui.design.agentAvatarSource
import ai.openclaw.app.voice.TalkFailureNotice
import ai.openclaw.app.voice.TalkPhase
import ai.openclaw.app.voice.TalkPresentation
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.LineBreak
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

private const val ICON_ONLY_FONT_SCALE = 1.6f

@Composable
internal fun TalkConversationPage(
  viewModel: MainViewModel,
  agentName: String,
  talk: TalkPresentation,
  failure: TalkFailureNotice?,
  onBack: () -> Unit,
  onEnd: () -> Unit,
  onOpenSettings: () -> Unit,
) {
  val muted by viewModel.talkMicrophoneMuted.collectAsState()
  val starting = talk.phase == TalkPhase.Starting
  VoicePage(
    title = nativeString("Talk"),
    onBack = onBack,
    centered = true,
    actions = {
      if (!starting) ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_settings), nativeString("Voice settings"), onOpenSettings)
    },
    footer = {
      if (starting) {
        Box(Modifier.fillMaxWidth().padding(start = 16.dp, top = 12.dp, end = 16.dp, bottom = 20.dp), contentAlignment = Alignment.CenterEnd) {
          ClawTextButton(nativeString("Cancel"), onEnd, Modifier.heightIn(min = 56.dp))
        }
      } else {
        VoiceCallControls(onEnd = onEnd) { VoiceMuteButton(viewModel, muted) }
      }
    },
  ) {
    TalkColumn {
      failure?.let {
        ClawStatusStrip(
          text = it.text,
          modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
          actionLabel = nativeString("Dismiss"),
          onAction = { viewModel.acknowledgeTalkModeFailure(it) },
          actionPadding = 8.dp,
        )
      }
      TalkIdentity(viewModel, agentName, detail = if (talk.turnBased) nativeString("Turn-based Talk") else nativeString("Realtime Talk"))
      TalkTurn(talk, muted, agentName)
      TalkWords(talk.words)
    }
  }
}

/** Keeps a finished reply readable when its audio could not play. */
@Composable
internal fun TalkUnspokenReplyPage(
  viewModel: MainViewModel,
  agentName: String,
  reply: String,
  onCheckAudio: () -> Unit,
  onClose: () -> Unit,
) {
  VoicePage(
    title = nativeString("Talk"),
    onBack = onClose,
    centered = true,
    footer = {
      VoiceFooter(
        secondary = { ClawTextButton(nativeString("Open chat"), onClose, it) },
        primary = { ClawPrimaryButton(nativeString("Check audio"), onCheckAudio, it) },
      )
    },
  ) {
    TalkColumn {
      VoiceNotice(nativeString("Couldn’t play the reply"), ImageVector.vectorResource(R.drawable.ic_symbol_volume_off), Modifier.padding(vertical = 4.dp))
      TalkIdentity(viewModel, agentName, detail = null)
      TalkWords(reply)
    }
  }
}

@Composable
private fun TalkColumn(content: @Composable ColumnScope.() -> Unit) {
  BoxWithConstraints(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 16.dp)) {
    Column(
      modifier = Modifier.fillMaxWidth(),
      horizontalAlignment = Alignment.CenterHorizontally,
      verticalArrangement = Arrangement.spacedBy((maxWidth * 0.09f).coerceIn(18.dp, 40.dp)),
      content = content,
    )
  }
}

@Composable
private fun TalkIdentity(
  viewModel: MainViewModel,
  agentName: String,
  detail: String?,
) {
  Column(horizontalAlignment = Alignment.CenterHorizontally) {
    VoiceAgentAvatar(viewModel, agentName, size = 80.dp)
    Spacer(Modifier.height(16.dp))
    VoiceAgentTitle(agentName)
    detail?.let { Text(it, Modifier.padding(top = 4.dp), style = ClawTheme.type.label.copy(fontWeight = FontWeight.Normal), color = ClawTheme.colors.textMuted) }
  }
}

/** Compose keeps the font's own height around a tighter line height; trimming it leaves the 30 sp line. */
private val agentTitleOverflow = 1.4.sp

@Composable
internal fun VoiceAgentTitle(name: String) {
  Text(
    text = name,
    modifier =
      Modifier.semantics { heading() }.layout { measurable, constraints ->
        val title = measurable.measure(constraints)
        val overflow = agentTitleOverflow.roundToPx()
        layout(title.width, title.height - 2 * overflow) { title.place(0, -overflow) }
      },
    style = ClawTheme.type.display.copy(fontSize = 24.sp, lineHeight = 30.sp, letterSpacing = (-0.6).sp),
    color = ClawTheme.colors.text,
    textAlign = TextAlign.Center,
  )
}

@Composable
internal fun VoiceAgentAvatar(
  viewModel: MainViewModel,
  agentName: String,
  size: Dp,
) {
  val agents by viewModel.gatewayAgents.collectAsState()
  val agentId by viewModel.chatSessionOwnerAgentId.collectAsState()
  val agent = agents.firstOrNull { it.id == agentId }
  ClawAgentAvatar(source = agent?.let(::agentAvatarSource), size = size) {
    Box(Modifier.size(size).background(ClawTheme.colors.surface, CircleShape), contentAlignment = Alignment.Center) {
      Text(agent?.emoji ?: agentName.take(1).uppercase(), style = ClawTheme.type.display.copy(fontSize = 34.sp, lineHeight = 40.sp), color = ClawTheme.colors.text)
    }
  }
}

@Composable
private fun TalkTurn(
  talk: TalkPresentation,
  muted: Boolean,
  agentName: String,
) {
  val label =
    when {
      talk.phase == TalkPhase.Starting -> nativeString("Starting Talk")
      talk.phase == TalkPhase.Waiting -> nativeString("Waiting for a reply")
      talk.phase == TalkPhase.Speaking -> nativeString("\$agentName is speaking", agentName)
      muted -> nativeString("Microphone muted")
      talk.turnBased -> nativeString("Listening · Sends when you pause")
      else -> nativeString("Listening")
    }
  Column(
    modifier = Modifier.fillMaxWidth().heightIn(min = 80.dp).semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite },
    horizontalAlignment = Alignment.CenterHorizontally,
    verticalArrangement = Arrangement.spacedBy(8.5.dp, Alignment.CenterVertically),
  ) {
    when (talk.phase) {
      TalkPhase.Starting, TalkPhase.Waiting -> {
        ClawSpinner(contentDescription = null, modifier = Modifier.padding(vertical = 14.dp))
      }

      TalkPhase.Listening, TalkPhase.Speaking -> {
        VoiceWaveBars(
          modifier =
            Modifier
              .fillMaxWidth(0.78f)
              .wrapContentWidth()
              .widthIn(max = 232.dp)
              .fillMaxWidth()
              .height(48.dp),
          level = if (muted && talk.phase == TalkPhase.Listening) 0f else 1f,
        )
      }
    }
    Text(label, style = ClawTheme.type.label.copy(lineHeight = 21.sp), color = ClawTheme.colors.accent, textAlign = TextAlign.Center)
    if (muted && (talk.phase == TalkPhase.Waiting || talk.phase == TalkPhase.Speaking)) {
      Text(nativeString("Microphone muted"), style = ClawTheme.type.label.copy(fontWeight = FontWeight.Normal), color = ClawTheme.colors.textMuted)
    }
  }
}

@Composable
private fun TalkWords(text: String) {
  Text(
    text = text,
    modifier = Modifier.widthIn(max = 320.dp),
    style =
      ClawTheme.type.body.copy(
        fontSize = 21.sp,
        lineHeight = 29.8.sp,
        letterSpacing = (-0.42).sp,
        lineBreak = LineBreak.Heading,
      ),
    color = ClawTheme.colors.text,
    textAlign = TextAlign.Center,
    minLines = 2,
  )
}

/** Controls shared by a conversation and a call. End is always last and never moves. */
@Composable
internal fun VoiceCallControls(
  onEnd: () -> Unit,
  keys: @Composable RowScope.() -> Unit,
) {
  BoxWithConstraints(Modifier.widthIn(max = 560.dp).fillMaxWidth().padding(start = 16.dp, top = 12.dp, end = 16.dp, bottom = 20.dp)) {
    val width = maxWidth
    Row(
      modifier = Modifier.fillMaxWidth(),
      horizontalArrangement = Arrangement.spacedBy((width * 0.0327f).coerceIn(8.dp, 16.dp), Alignment.CenterHorizontally),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      keys()
      VoiceEndButton(onEnd)
    }
  }
}

@Composable
internal fun VoiceMuteButton(
  viewModel: MainViewModel,
  muted: Boolean,
  enabled: Boolean = true,
) {
  VoiceKey(
    icon = if (muted) R.drawable.ic_symbol_mic_off else R.drawable.ic_symbol_mic_none,
    label = if (muted) nativeString("Unmute microphone") else nativeString("Mute microphone"),
    checked = muted,
    enabled = enabled,
    onToggle = { viewModel.setTalkMicrophoneMuted(!muted) },
  )
}

@Composable
internal fun VoiceKey(
  icon: Int,
  label: String,
  checked: Boolean,
  enabled: Boolean = true,
  onToggle: () -> Unit,
) {
  val colors = ClawTheme.colors
  Box(
    modifier =
      Modifier
        .width(54.6.dp)
        .height(56.dp)
        .clip(RoundedCornerShape(28.dp))
        .background(if (checked) colors.accentSoft else colors.surface)
        .toggleable(value = checked, enabled = enabled, role = Role.Switch, onValueChange = { onToggle() })
        .semantics { contentDescription = label },
    contentAlignment = Alignment.Center,
  ) {
    Icon(ImageVector.vectorResource(icon), contentDescription = null, modifier = Modifier.size(24.dp), tint = if (checked) colors.selectedAccent else colors.text)
  }
}

@Composable
internal fun VoiceEndButton(onEnd: () -> Unit) {
  val iconOnly = LocalDensity.current.fontScale >= ICON_ONLY_FONT_SCALE
  val label = nativeString("End conversation")
  Surface(
    onClick = onEnd,
    modifier = Modifier.height(56.dp).semantics { contentDescription = label },
    shape = RoundedCornerShape(28.dp),
    color = ClawTheme.colors.dangerFill,
    contentColor = ClawTheme.colors.onDangerFill,
  ) {
    Row(
      modifier = Modifier.padding(horizontal = if (iconOnly) 16.dp else 22.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
      Icon(ImageVector.vectorResource(R.drawable.ic_symbol_call_end), contentDescription = null, modifier = Modifier.size(24.dp))
      if (!iconOnly) Text(nativeString("End"), style = ClawTheme.type.body.copy(fontWeight = FontWeight.SemiBold))
    }
  }
}
