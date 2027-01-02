package ai.openclaw.app.ui.chat

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.chat.ComposerMicPermission
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.voice.SpeechRecognitionListenerAdapter
import ai.openclaw.app.voice.TalkAudioLevel
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.util.Locale

internal enum class ChatDictationFailure {
  Unavailable,
  PermissionRequired,
  Busy,
  Network,
  NoSpeech,
  Generic,
}

internal sealed interface ChatDictationState {
  data object Idle : ChatDictationState

  data object Starting : ChatDictationState

  data object Listening : ChatDictationState

  data object Transcribing : ChatDictationState

  data class Failure(
    val reason: ChatDictationFailure,
  ) : ChatDictationState
}

internal val ChatDictationState.isActive: Boolean
  get() = this is ChatDictationState.Starting || this is ChatDictationState.Listening || this is ChatDictationState.Transcribing

internal sealed interface ChatDictationRecognitionEvent {
  data object Ready : ChatDictationRecognitionEvent

  data object EndOfSpeech : ChatDictationRecognitionEvent

  data class PartialTranscript(
    val text: String,
  ) : ChatDictationRecognitionEvent

  data class Transcript(
    val text: String,
  ) : ChatDictationRecognitionEvent

  data class Level(
    val value: Float,
  ) : ChatDictationRecognitionEvent

  data class Error(
    val code: Int,
  ) : ChatDictationRecognitionEvent
}

internal interface ChatDictationRecognizer {
  val isAvailable: Boolean

  fun start(onEvent: (ChatDictationRecognitionEvent) -> Unit)

  fun finish()

  fun cancel()

  fun destroy()
}

internal fun isOnDeviceDictationAvailable(context: Context): Boolean = runCatching { SpeechRecognizer.isOnDeviceRecognitionAvailable(context.applicationContext) }.getOrDefault(false)

internal class AndroidChatDictationRecognizer(
  context: Context,
) : ChatDictationRecognizer {
  private val appContext = context.applicationContext
  override val isAvailable: Boolean = isOnDeviceDictationAvailable(appContext)
  private var generation = 0L
  private var recognizer: SpeechRecognizer? = null

  override fun start(onEvent: (ChatDictationRecognitionEvent) -> Unit) {
    generation += 1
    val operation = generation

    fun emit(event: ChatDictationRecognitionEvent) {
      if (operation == generation) onEvent(event)
    }
    retireRecognizer()
    val active = SpeechRecognizer.createOnDeviceSpeechRecognizer(appContext)
    active.setRecognitionListener(
      object : SpeechRecognitionListenerAdapter() {
        override fun onReadyForSpeech(params: Bundle?) {
          emit(ChatDictationRecognitionEvent.Ready)
        }

        override fun onResults(results: Bundle?) {
          val transcript =
            results
              ?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
              ?.firstOrNull()
              ?.trim()
              .orEmpty()
          if (transcript.isEmpty()) {
            emit(ChatDictationRecognitionEvent.Error(SpeechRecognizer.ERROR_NO_MATCH))
          } else {
            emit(ChatDictationRecognitionEvent.Transcript(transcript))
          }
        }

        override fun onError(error: Int) {
          emit(ChatDictationRecognitionEvent.Error(error))
        }

        override fun onBeginningOfSpeech() {
          emit(ChatDictationRecognitionEvent.Ready)
        }

        override fun onRmsChanged(rmsdB: Float) {
          // The platform meter reports roughly -2 dB for silence to 10 dB for close speech.
          emit(ChatDictationRecognitionEvent.Level(((rmsdB + 2f) / 12f).coerceIn(0f, 1f)))
        }

        override fun onEndOfSpeech() {
          emit(ChatDictationRecognitionEvent.EndOfSpeech)
        }

        override fun onPartialResults(partialResults: Bundle?) {
          val transcript = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull().orEmpty()
          emit(ChatDictationRecognitionEvent.PartialTranscript(transcript))
        }
      },
    )
    recognizer = active
    try {
      active.startListening(
        Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
          putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
          putExtra(RecognizerIntent.EXTRA_LANGUAGE, Locale.getDefault().toLanguageTag())
          putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
          putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
          putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 3)
          putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, appContext.packageName)
        },
      )
    } catch (error: Throwable) {
      if (operation == generation) {
        retireRecognizer()
        onEvent(ChatDictationRecognitionEvent.Error(SpeechRecognizer.ERROR_CLIENT))
      }
    }
  }

  override fun finish() {
    recognizer?.stopListening()
  }

  override fun cancel() {
    generation += 1
    retireRecognizer()
  }

  override fun destroy() = cancel()

  private fun retireRecognizer() {
    val active = recognizer
    recognizer = null
    runCatching { active?.cancel() }
    runCatching { active?.destroy() }
  }
}

internal data class ChatDictationResult(
  val text: String,
  val isFinal: Boolean,
)

internal class ChatDictationController(
  private val recognizer: ChatDictationRecognizer,
  private val requestPermission: suspend () -> Boolean,
  private val acquireMic: () -> Boolean,
  private val releaseMic: () -> Unit,
) {
  private val lock = Any()
  private val _state = MutableStateFlow<ChatDictationState>(ChatDictationState.Idle)
  val state: StateFlow<ChatDictationState> = _state.asStateFlow()
  private val _partialTranscript = MutableStateFlow("")
  val partialTranscript: StateFlow<String> = _partialTranscript.asStateFlow()
  private val _inputLevel = MutableStateFlow(0f)
  val inputLevel: StateFlow<Float> = _inputLevel.asStateFlow()

  private var pendingPermission: ComposerMicPermission? = null
  private var completion: CompletableDeferred<ChatDictationResult?>? = null
  private var ownsMic = false
  private var generation = 0L

  suspend fun start(): String? = startForDraft()?.text

  suspend fun startForDraft(): ChatDictationResult? {
    val permission = ComposerMicPermission()
    val operation =
      synchronized(lock) {
        if (_state.value.isActive) return null
        pendingPermission = permission
        generation += 1
        _partialTranscript.value = ""
        _state.value = ChatDictationState.Starting
        generation
      }
    if (!recognizer.isAvailable) {
      fail(operation, ChatDictationFailure.Unavailable)
      return null
    }
    val permitted =
      try {
        permission.await(requestPermission)
      } catch (error: CancellationException) {
        cancel(operation)
        throw error
      }
    if (!permitted) {
      fail(operation, ChatDictationFailure.PermissionRequired)
      return null
    }

    val pending =
      synchronized(lock) {
        if (operation != generation || _state.value !is ChatDictationState.Starting) return null
        pendingPermission = null
        if (!acquireMic()) {
          _state.value = ChatDictationState.Failure(ChatDictationFailure.Busy)
          return null
        }
        ownsMic = true
        CompletableDeferred<ChatDictationResult?>().also {
          completion = it
        }
      }
    try {
      recognizer.start { event -> handleEvent(operation, event) }
    } catch (_: Throwable) {
      fail(operation, ChatDictationFailure.Generic)
    }
    return try {
      pending.await()
    } catch (error: CancellationException) {
      cancel(operation)
      throw error
    }
  }

  fun finish() {
    val operation =
      synchronized(lock) {
        when (_state.value) {
          ChatDictationState.Listening -> {
            _state.value = ChatDictationState.Transcribing
            generation
          }

          ChatDictationState.Starting, ChatDictationState.Transcribing -> {
            null
          }

          else -> {
            return
          }
        }
      }
    if (operation == null) {
      cancel()
    } else {
      try {
        recognizer.finish()
      } catch (_: Throwable) {
        fail(operation, ChatDictationFailure.Generic)
      }
    }
  }

  fun interrupt() = settle(null, ChatDictationState.Idle, keepPartial = true)

  fun cancel() = cancel(null)

  private fun cancel(operation: Long?) = settle(operation, ChatDictationState.Idle)

  fun destroy() {
    cancel()
    recognizer.destroy()
  }

  private fun handleEvent(
    operation: Long,
    event: ChatDictationRecognitionEvent,
  ) {
    when (event) {
      ChatDictationRecognitionEvent.Ready -> {
        synchronized(lock) {
          if (operation == generation && _state.value is ChatDictationState.Starting) {
            _state.value = ChatDictationState.Listening
          }
        }
      }

      ChatDictationRecognitionEvent.EndOfSpeech -> {
        synchronized(lock) {
          if (operation == generation && _state.value.isActive) _state.value = ChatDictationState.Transcribing
        }
      }

      is ChatDictationRecognitionEvent.PartialTranscript -> {
        val transcript = event.text.trim()
        if (transcript.isEmpty()) return
        synchronized(lock) {
          if (operation == generation && _state.value.isActive) _partialTranscript.value = transcript
        }
      }

      is ChatDictationRecognitionEvent.Level -> {
        synchronized(lock) {
          if (operation == generation && _state.value is ChatDictationState.Listening) _inputLevel.value = TalkAudioLevel.smoothed(_inputLevel.value, event.value)
        }
      }

      is ChatDictationRecognitionEvent.Transcript -> {
        settle(operation, ChatDictationState.Idle, event.text, requireCompletion = true)
      }

      is ChatDictationRecognitionEvent.Error -> {
        // Words already on screen survive a recognizer that gives up on the final pass.
        val finishing = synchronized(lock) { operation == generation && _state.value is ChatDictationState.Transcribing && _partialTranscript.value.isNotEmpty() }
        if (finishing) settle(operation, ChatDictationState.Idle, keepPartial = true) else fail(operation, dictationFailureForError(event.code))
      }
    }
  }

  private fun fail(
    operation: Long,
    reason: ChatDictationFailure,
  ) = settle(operation, ChatDictationState.Failure(reason))

  private fun settle(
    operation: Long?,
    nextState: ChatDictationState,
    transcript: String? = null,
    requireCompletion: Boolean = false,
    keepPartial: Boolean = false,
  ) {
    val permission: ComposerMicPermission?
    val result: String?
    val pending =
      synchronized(lock) {
        if (operation != null && operation != generation) return
        generation += 1
        if (requireCompletion && completion == null) return
        permission = pendingPermission
        pendingPermission = null
        result = if (keepPartial) _partialTranscript.value else transcript
        completion.also {
          completion = null
          _partialTranscript.value = ""
          _inputLevel.value = 0f
          _state.value = nextState
        }
      }
    // Keep shared microphone ownership until the platform recognizer is retired;
    // otherwise another capture path can start while SpeechRecognizer still owns it.
    recognizer.cancel()
    val shouldRelease =
      synchronized(lock) {
        if (!ownsMic) return@synchronized false
        ownsMic = false
        true
      }
    if (shouldRelease) releaseMic()
    permission?.cancel()
    pending?.complete(result?.trim()?.takeIf(String::isNotEmpty)?.let { ChatDictationResult(it, isFinal = !keepPartial) })
  }
}

internal fun dictationFailureForError(code: Int): ChatDictationFailure =
  when (code) {
    SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> ChatDictationFailure.PermissionRequired

    SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> ChatDictationFailure.Busy

    SpeechRecognizer.ERROR_NETWORK,
    SpeechRecognizer.ERROR_NETWORK_TIMEOUT,
    -> ChatDictationFailure.Network

    SpeechRecognizer.ERROR_NO_MATCH,
    SpeechRecognizer.ERROR_SPEECH_TIMEOUT,
    -> ChatDictationFailure.NoSpeech

    SpeechRecognizer.ERROR_SERVER_DISCONNECTED,
    SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED,
    SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE,
    -> ChatDictationFailure.Unavailable

    else -> ChatDictationFailure.Generic
  }

@Composable
internal fun rememberChatDictationController(viewModel: MainViewModel): ChatDictationController {
  val context = LocalContext.current.applicationContext
  val lifecycleOwner = LocalLifecycleOwner.current
  val controller =
    remember(context, viewModel) {
      ChatDictationController(
        recognizer = AndroidChatDictationRecognizer(context),
        requestPermission = viewModel::requestRecordAudioPermission,
        acquireMic = viewModel::tryAcquireDictationMic,
        releaseMic = viewModel::releaseDictationMic,
      )
    }
  DisposableEffect(controller, lifecycleOwner) {
    val observer =
      LifecycleEventObserver { _, event ->
        if (event == Lifecycle.Event.ON_STOP) controller.interrupt()
      }
    lifecycleOwner.lifecycle.addObserver(observer)
    onDispose {
      lifecycleOwner.lifecycle.removeObserver(observer)
      controller.destroy()
    }
  }
  return controller
}

@Composable
internal fun ChatComposerMicButton(
  dictationState: ChatDictationState,
  dictationEnabled: Boolean,
  voiceNoteEnabled: Boolean,
  onToggleDictation: () -> Unit,
  onStartVoiceNote: () -> Unit,
  modifier: Modifier = Modifier,
  onOpenVoiceOptions: (() -> Unit)? = null,
) {
  val dictationActive = dictationState.isActive
  val hapticFeedback = LocalHapticFeedback.current
  val interactionEnabled = dictationActive || dictationEnabled || voiceNoteEnabled || onOpenVoiceOptions != null
  val longPressAction: (() -> Unit)? =
    if (voiceNoteEnabled) {
      {
        hapticFeedback.performHapticFeedback(HapticFeedbackType.LongPress)
        onStartVoiceNote()
      }
    } else {
      null
    }
  val dictationActionLabel =
    if (dictationState is ChatDictationState.Starting || dictationState is ChatDictationState.Transcribing) {
      nativeString("Cancel dictation")
    } else if (dictationActive) {
      nativeString("Stop Dictation")
    } else {
      nativeString("Dictate")
    }

  Surface(
    modifier =
      modifier
        .minimumInteractiveComponentSize()
        .size(ClawTheme.spacing.touchTarget)
        .combinedClickable(
          enabled = interactionEnabled,
          onClickLabel = dictationActionLabel,
          role = Role.Button,
          onLongClickLabel =
            if (onOpenVoiceOptions != null) {
              nativeString("Voice options")
            } else if (voiceNoteEnabled) {
              voiceNoteRecordLabel()
            } else {
              null
            },
          onLongClick = if (dictationActive) null else onOpenVoiceOptions ?: longPressAction,
          onClick = {
            if (dictationActive || dictationEnabled) onToggleDictation() else onOpenVoiceOptions?.invoke()
          },
        ),
    shape = CircleShape,
    color = Color.Transparent,
    contentColor =
      when {
        dictationActive -> ClawTheme.colors.primary
        dictationEnabled || voiceNoteEnabled -> ClawTheme.colors.text
        else -> ClawTheme.colors.textSubtle
      },
  ) {
    Box(
      modifier = Modifier.padding(8.dp),
      contentAlignment = Alignment.Center,
    ) {
      Icon(
        imageVector =
          when (dictationState) {
            ChatDictationState.Starting, ChatDictationState.Transcribing -> ImageVector.vectorResource(R.drawable.ic_symbol_close)
            ChatDictationState.Listening -> ImageVector.vectorResource(R.drawable.ic_symbol_stop)
            else -> ImageVector.vectorResource(R.drawable.ic_symbol_mic_none)
          },
        contentDescription = dictationActionLabel,
        modifier = Modifier.size(22.dp),
      )
    }
  }
}

@Composable
internal fun ChatDictationError(state: ChatDictationState) {
  val reason = (state as? ChatDictationState.Failure)?.reason ?: return
  val message =
    when (reason) {
      ChatDictationFailure.Unavailable -> nativeString("On-device speech recognition is unavailable.")
      ChatDictationFailure.PermissionRequired -> nativeString("Microphone permission is required.")
      ChatDictationFailure.Busy -> nativeString("Microphone is busy. Stop other recording and try again.")
      ChatDictationFailure.Network -> nativeString("Speech recognition lost its connection. Tap the microphone to try again.")
      ChatDictationFailure.NoSpeech -> nativeString("No speech detected. Tap the microphone and try again.")
      ChatDictationFailure.Generic -> nativeString("Dictation failed. Tap the microphone to try again.")
    }
  Text(text = message, style = ClawTheme.type.caption, color = ClawTheme.colors.danger)
}
