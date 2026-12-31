package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawListItem
import ai.openclaw.app.ui.design.ClawPanel
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawSegmentedControl
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.voice.DictationPackFailure
import ai.openclaw.app.voice.DictationPackState
import ai.openclaw.app.voice.DictationPacks
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.platform.LocalConfiguration
import kotlin.math.roundToInt

private fun megabytes(bytes: Long): Int = (bytes / 1_000_000.0).roundToInt()

@Composable
internal fun DictationPackOffer(
  packs: DictationPacks,
  pack: String,
  onAnswer: () -> Unit,
) {
  val states by packs.states.collectAsState()
  val bytes = (states[pack] as? DictationPackState.NotDownloaded)?.bytesLeft ?: return

  fun answer(accepted: Boolean) {
    packs.answerOffer(pack, accepted)
    onAnswer()
  }

  AppConfirmationDialog(
    title = nativeString("Dictate on this device?"),
    confirmLabel = nativeString("Download"),
    dismissLabel = nativeString("Not now"),
    onConfirm = { answer(accepted = true) },
    onDismiss = { answer(accepted = false) },
    text = {
      val language = LocalConfiguration.current.locales[0].displayLanguage
      Text(nativeString("Download the \$language voice pack (\$size MB). Once it is ready, your audio stays on this device. Until then, dictation uses the system's speech recognition.", language, megabytes(bytes)))
    },
  )
}

@Composable
internal fun DictationEnginePanel(viewModel: MainViewModel) {
  val packs = viewModel.dictationPacks
  val states by packs.states.collectAsState()
  val onDevice by viewModel.onDeviceDictation.collectAsState()
  val locale = LocalConfiguration.current.locales[0]
  val current = packs.currentPack()
  val visible =
    listOfNotNull(current) +
      states.filter { (pack, state) -> pack != current && (state !is DictationPackState.NotDownloaded || state.failure != null) }.keys

  ClawPanel(verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs)) {
    Text(text = nativeString("Dictation engine"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
    ClawSegmentedControl(
      options = listOf(true, false),
      selected = onDevice,
      onSelect = viewModel::setOnDeviceDictation,
      optionLabel = { if (it) nativeString("On this device") else nativeString("System") },
    )
    if (onDevice && current == null) {
      Text(
        text = nativeString("Not available in \$language", locale.displayLanguage),
        style = ClawTheme.type.caption,
        color = ClawTheme.colors.textMuted,
      )
    }
    visible.forEach { pack ->
      val state = states.getValue(pack)
      ClawListItem(
        title = packs.catalog.languageNames(pack, locale),
        subtitle = dictationPackStatus(state),
        trailing = {
          Column(horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs)) {
            if (state is DictationPackState.NotDownloaded) {
              ClawSecondaryButton(text = nativeString("Download"), onClick = { packs.download(pack) })
            }
            if (state !is DictationPackState.NotDownloaded || state.failure != null) {
              ClawSecondaryButton(text = nativeString("Remove"), onClick = { packs.remove(pack) })
            }
          }
        },
      )
    }
  }
}

private fun dictationPackStatus(state: DictationPackState): String =
  when (state) {
    is DictationPackState.NotDownloaded -> {
      when (state.failure) {
        DictationPackFailure.Interrupted -> nativeString("Download stopped. Try again to continue.")
        DictationPackFailure.Storage -> nativeString("Not enough storage for this voice pack.")
        null -> nativeString("Not downloaded · \$size MB", megabytes(state.bytesLeft))
      }
    }

    is DictationPackState.Downloading -> {
      nativeString("Downloading… \$percent%", state.percent)
    }

    is DictationPackState.Downloaded -> {
      nativeString("Downloaded · \$size MB", megabytes(state.bytes))
    }
  }
