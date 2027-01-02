package ai.openclaw.app.ui.chat

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.chat.AndroidVoiceNoteRecordingEngine
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.chat.VoiceNoteRecorderController
import ai.openclaw.app.chat.VoiceNoteRecorderState
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@Composable
internal fun rememberVoiceNoteRecorderController(
  viewModel: MainViewModel,
  ownerKey: ChatComposerOwner,
  mainSessionKey: String,
  onFinished: (String, PendingAttachment) -> Unit,
): VoiceNoteRecorderController {
  val context = LocalContext.current.applicationContext
  val lifecycleOwner = LocalLifecycleOwner.current
  val scope = rememberCoroutineScope()
  val currentOnFinished by rememberUpdatedState(onFinished)
  val ownerTracker = remember { VoiceNoteRecorderOwnerTracker(ownerKey) }
  lateinit var controller: VoiceNoteRecorderController
  controller =
    remember(context, viewModel, scope) {
      VoiceNoteRecorderController(
        scope = scope,
        outputDirectory = context.cacheDir,
        engine = AndroidVoiceNoteRecordingEngine(context),
        requestPermission = viewModel::requestRecordAudioPermission,
        acquireMic = viewModel::tryAcquireVoiceNoteMic,
        releaseMic = viewModel::releaseVoiceNoteMic,
        onFinished = { recording ->
          scope.launch(Dispatchers.IO) {
            val attachment = runCatching { stageVoiceNoteAttachment(recording) }
            withContext(Dispatchers.Main) {
              if (!controller.canCommitPreparation(recording.id)) return@withContext
              attachment.fold(
                onSuccess = {
                  currentOnFinished(recording.id, it)
                  controller.completePreparation()
                },
                onFailure = { controller.reportFailure("Could not prepare voice note.") },
              )
            }
          }
        },
      )
    }
  LaunchedEffect(controller, ownerKey, mainSessionKey) {
    if (!ownerTracker.moveTo(ownerKey, mainSessionKey)) controller.cancel()
  }
  DisposableEffect(controller, lifecycleOwner) {
    val observer =
      LifecycleEventObserver { _, event ->
        if (event == Lifecycle.Event.ON_STOP) controller.cancel()
      }
    lifecycleOwner.lifecycle.addObserver(observer)
    onDispose {
      lifecycleOwner.lifecycle.removeObserver(observer)
      controller.cancel()
    }
  }
  return controller
}

internal class VoiceNoteRecorderOwnerTracker(
  initialOwner: ChatComposerOwner,
) {
  private var owner = initialOwner

  /** Returns false only when the next owner represents a genuinely different chat. */
  fun moveTo(
    next: ChatComposerOwner,
    mainSessionKey: String,
  ): Boolean {
    val retain = owner == next || shouldMigrateComposerDraft(owner, next, mainSessionKey)
    owner = next
    return retain
  }
}

@Composable
internal fun voiceNoteRecordLabel(): String = nativeString("Record voice note")

@Composable
internal fun VoiceNoteRecorderError(state: VoiceNoteRecorderState) {
  val message = (state as? VoiceNoteRecorderState.Failure)?.message ?: return
  Text(text = message, style = ClawTheme.type.caption, color = ClawTheme.colors.danger)
}

internal fun ChatMessageContent.isAudioAttachment(): Boolean = type == "audio" || (type != "file" && mimeType?.startsWith("audio/") == true)

@Composable
internal fun ChatRoundButton(
  onClick: () -> Unit,
  contentColor: Color,
  background: Color,
  modifier: Modifier = Modifier,
  enabled: Boolean = true,
  content: @Composable () -> Unit,
) {
  Surface(
    onClick = onClick,
    enabled = enabled,
    modifier = Modifier.size(ClawTheme.spacing.touchTarget).then(modifier),
    shape = CircleShape,
    color = Color.Transparent,
    contentColor = contentColor,
  ) {
    Box(modifier = Modifier.padding(8.dp).background(background, CircleShape), contentAlignment = Alignment.Center) {
      content()
    }
  }
}
