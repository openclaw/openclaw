package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.clawFocusRing
import ai.openclaw.app.voice.VoiceWakePreferences
import ai.openclaw.app.voice.VoiceWakeWordsSave
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp

@Composable
internal fun VoiceWakeScreen(
  viewModel: MainViewModel,
  gatewayName: String,
  savedWords: List<String>,
  edits: Map<Int, String?>,
  onEdit: (Int, String?) -> Unit,
  onEnabledChange: (Boolean) -> Unit,
  onBack: () -> Unit,
) {
  val enabled by viewModel.voiceWakeEnabled.collectAsState()
  val status by viewModel.voiceWakeStatusText.collectAsState()
  val lastCommand by viewModel.voiceWakeLastTriggeredCommand.collectAsState()
  val connected by viewModel.isConnected.collectAsState()
  val save by viewModel.voiceWakeWordsSave.collectAsState()
  val saving = save == VoiceWakeWordsSave.Saving
  val fields =
    (savedWords.indices.associateWith { savedWords[it] } + edits).toSortedMap().mapNotNull { (slot, word) ->
      word?.let { slot to it }
    }
  val words = fields.map { it.second }
  val canSave = connected && !saving && words.size <= VoiceWakePreferences.maxWords && words.any(String::isNotBlank)
  val submit: () -> Unit = { if (canSave) viewModel.setVoiceWakeWords(words) }
  VoicePage(
    title = nativeString("Voice Wake"),
    onBack = onBack,
    footer = {
      VoiceFooter { modifier ->
        when {
          saving -> ClawSecondaryButton(nativeString("Saving"), {}, modifier, enabled = false, loading = true)
          canSave -> ClawPrimaryButton(nativeString("Save wake words"), submit, modifier)
          else -> ClawSecondaryButton(nativeString("Save wake words"), {}, modifier, enabled = false)
        }
      }
    },
  ) {
    VoiceSwitchRow(
      title = nativeString("Listen for wake words"),
      detail = nativeString("Listens on this phone in the background with microphone access."),
      checked = enabled,
      onCheckedChange = onEnabledChange,
    )
    if (enabled) {
      ClawRow(
        title = status,
        detail = lastCommand?.let { nativeString("Last command: \$command", it) },
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_hearing),
      )
    }
    VoiceSectionLabel(nativeString("Wake words"))
    fields.forEachIndexed { index, (slot, word) ->
      WakeWordField(
        word = word,
        number = index + 1,
        enabled = !saving,
        onChange = { updated -> onEdit(slot, updated) },
        onRemove = { onEdit(slot, null) },
      )
    }
    if (!saving && words.size < VoiceWakePreferences.maxWords) {
      val newSlot = maxOf(VoiceWakePreferences.maxWords, (fields.lastOrNull()?.first ?: -1) + 1)
      ClawTextButton(
        text = nativeString("Add wake word"),
        onClick = { onEdit(newSlot, "") },
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_add),
      )
    }
    if (!connected) {
      ClawStatusStrip(
        text = nativeString("Connect to \$gatewayName to save", gatewayName),
        modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_cloud_off),
        actionLabel = nativeString("Retry"),
        onAction = viewModel::refreshGatewayConnection,
        actionPadding = 8.dp,
      )
    } else if (save == VoiceWakeWordsSave.Failed) {
      ClawStatusStrip(
        text = nativeString("Couldn’t save wake words"),
        modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
        status = ClawStatus.Danger,
        actionLabel = if (canSave) nativeString("Retry") else null,
        onAction = submit,
        actionPadding = 8.dp,
      )
    }
  }
}

@Composable
private fun WakeWordField(
  word: String,
  number: Int,
  enabled: Boolean,
  onChange: (String) -> Unit,
  onRemove: () -> Unit,
) {
  val interactionSource = remember { MutableInteractionSource() }
  val shape = RoundedCornerShape(ClawTheme.radii.control)
  val fieldLabel = nativeString("Wake word \$number", number)
  Row(
    modifier = Modifier.padding(start = 12.dp, top = if (number == 1) 4.dp else 0.dp, end = 4.dp, bottom = 10.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(4.dp),
  ) {
    BasicTextField(
      value = word,
      onValueChange = onChange,
      modifier = Modifier.weight(1f).semantics { contentDescription = fieldLabel },
      readOnly = !enabled,
      singleLine = true,
      textStyle = ClawTheme.type.body.copy(color = ClawTheme.colors.text),
      cursorBrush = SolidColor(ClawTheme.colors.accent),
      interactionSource = interactionSource,
      decorationBox = { field ->
        Box(
          modifier =
            Modifier
              .heightIn(min = 56.dp)
              .background(ClawTheme.colors.canvas, shape)
              .border(1.dp, ClawTheme.colors.textMuted, shape)
              .clawFocusRing(interactionSource, shape)
              .padding(horizontal = 16.dp, vertical = 12.dp),
          contentAlignment = Alignment.CenterStart,
        ) {
          field()
        }
      },
    )
    ClawPlainIconButton(
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_delete),
      contentDescription = if (word.isBlank()) nativeString("Remove wake word") else nativeString("Remove \$word", word),
      onClick = onRemove,
      enabled = enabled,
      iconSize = ClawTheme.spacing.rowIcon,
    )
  }
}

/** Explains background listening before Android asks for the microphone. */
@Composable
internal fun VoiceWakePermissionScreen(
  exampleWord: String?,
  onAllow: () -> Unit,
  onBack: () -> Unit,
) {
  VoicePage(
    title = nativeString("Voice Wake"),
    onBack = onBack,
    footer = {
      VoiceFooter(
        secondary = { ClawTextButton(nativeString("Not now"), onBack, it) },
        primary = { ClawPrimaryButton(nativeString("Allow microphone"), onAllow, it) },
      )
    },
  ) {
    VoiceHeading(
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_mic_none),
      title = nativeString("Listen for wake words?"),
      text =
        if (exampleWord == null) {
          nativeString("With microphone access, this phone listens for your wake words even in the background.")
        } else {
          nativeString("With microphone access, this phone listens for words like “\$word” even in the background.", exampleWord)
        },
    )
  }
}
