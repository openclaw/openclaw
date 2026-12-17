package ai.openclaw.app.ui.chat

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.chat.ComposerMicPermission
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.voice.SpeechRecognitionListenerAdapter
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionSupport
import android.speech.RecognitionSupportCallback
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.annotation.RequiresApi
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.outlined.MicNone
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
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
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
  LanguageNotInstalled,
  LanguageDownloadRequested,
  LanguageDownloading,
  LanguageUnsupported,
  PermissionRequired,
  Busy,
  Network,
  NoSpeech,
  TimedOut,
  Generic,
}

/** Failures where recording a voice note is the useful next step. */
internal val VOICE_NOTE_FALLBACK_FAILURES =
  setOf(
    ChatDictationFailure.Unavailable,
    ChatDictationFailure.LanguageNotInstalled,
    ChatDictationFailure.LanguageDownloadRequested,
    ChatDictationFailure.LanguageDownloading,
    ChatDictationFailure.LanguageUnsupported,
  )

/** What is known about getting a missing on-device language model. */
internal enum class ChatDictationLanguageDownload {
  /** The platform reports the model as pending download. */
  Pending,

  /** This app asked the platform to download it; progress is not known. */
  Requested,

  /** No download was requested (Android 12, or the request failed). */
  NotRequested,
}

/** How long a stopped dictation may wait for the platform's final result. */
internal const val CHAT_DICTATION_FINAL_RESULT_TIMEOUT_MS = 10_000L

/** Schedules [action] after [delayMillis]; the returned function cancels it. */
internal typealias ChatDictationTimeoutScheduler = (delayMillis: Long, action: () -> Unit) -> () -> Unit

internal sealed interface OnDeviceDictationLanguage {
  /** Listen in [languageTag]; [downloadRequestedTag] is a better match Android should download. */
  data class Listen(
    val languageTag: String,
    val downloadRequestedTag: String? = null,
  ) : OnDeviceDictationLanguage

  /** No installed match yet; the requested language is (or should start) downloading. */
  data class Downloading(
    val languageTag: String,
    val requestDownload: Boolean,
  ) : OnDeviceDictationLanguage

  data object Unsupported : OnDeviceDictationLanguage
}

/**
 * Picks the on-device recognition language for [requestedTag] from the platform's
 * recognition support lists. A regional variant that is not installed (for example
 * en-GB while only en-US is installed) falls back to an installed variant of the same
 * language instead of failing after the user has already spoken.
 */
internal fun chooseOnDeviceDictationLanguage(
  requestedTag: String,
  installed: List<String>,
  pending: List<String>,
  supported: List<String>,
): OnDeviceDictationLanguage {
  val requested = dictationLocale(requestedTag)

  fun List<String>.exact(): String? = firstOrNull { dictationLocale(it) == requested }

  fun List<String>.sameLanguage(): String? = firstOrNull { dictationLocale(it).language == requested.language }

  installed.exact()?.let { return OnDeviceDictationLanguage.Listen(it) }
  if (installed.isEmpty() && pending.isEmpty() && supported.isEmpty()) {
    // The service reported nothing usable; keep the previous behavior and let it decide.
    return OnDeviceDictationLanguage.Listen(requestedTag)
  }
  val downloadable = if (pending.exact() != null) null else supported.exact()
  installed.sameLanguage()?.let { return OnDeviceDictationLanguage.Listen(it, downloadRequestedTag = downloadable) }
  pending.exact()?.let { return OnDeviceDictationLanguage.Downloading(it, requestDownload = false) }
  supported.exact()?.let { return OnDeviceDictationLanguage.Downloading(it, requestDownload = true) }
  pending.sameLanguage()?.let { return OnDeviceDictationLanguage.Downloading(it, requestDownload = false) }
  supported.sameLanguage()?.let { return OnDeviceDictationLanguage.Downloading(it, requestDownload = true) }
  return OnDeviceDictationLanguage.Unsupported
}

private fun dictationLocale(tag: String): Locale = Locale.forLanguageTag(tag.trim().replace('_', '-'))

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

  data class Error(
    val code: Int,
  ) : ChatDictationRecognitionEvent

  data class LanguageNotInstalled(
    val download: ChatDictationLanguageDownload,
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
  private val requestedModelDownloads = mutableSetOf<String>()
  private val mainHandler = Handler(Looper.getMainLooper())

  override fun start(onEvent: (ChatDictationRecognitionEvent) -> Unit) {
    generation += 1
    val operation = generation
    val requestedTag = Locale.getDefault().toLanguageTag()

    fun emit(event: ChatDictationRecognitionEvent) {
      if (operation == generation) onEvent(event)
    }
    retireRecognizer()
    val active = SpeechRecognizer.createOnDeviceSpeechRecognizer(appContext)
    var listeningTag = requestedTag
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
          if (error == SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE) {
            val requested =
              operation == generation &&
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                requestModelDownload(active, listeningTag)
            emit(
              ChatDictationRecognitionEvent.LanguageNotInstalled(
                if (requested) ChatDictationLanguageDownload.Requested else ChatDictationLanguageDownload.NotRequested,
              ),
            )
          } else {
            emit(ChatDictationRecognitionEvent.Error(error))
          }
        }

        override fun onBeginningOfSpeech() {
          emit(ChatDictationRecognitionEvent.Ready)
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

    fun listen(languageTag: String) {
      if (operation != generation) return
      listeningTag = languageTag
      try {
        active.startListening(recognitionIntent(languageTag))
      } catch (error: Throwable) {
        if (operation == generation) {
          retireRecognizer()
          onEvent(ChatDictationRecognitionEvent.Error(SpeechRecognizer.ERROR_CLIENT))
        }
      }
    }

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      checkSupportThenListen(
        active = active,
        requestedTag = requestedTag,
        isCurrent = { operation == generation },
        listen = { tag -> listen(tag) },
        emit = { event -> emit(event) },
      )
    } else {
      listen(requestedTag)
    }
  }

  @RequiresApi(Build.VERSION_CODES.TIRAMISU)
  private fun checkSupportThenListen(
    active: SpeechRecognizer,
    requestedTag: String,
    isCurrent: () -> Boolean,
    listen: (String) -> Unit,
    emit: (ChatDictationRecognitionEvent) -> Unit,
  ) {
    val callback =
      object : RecognitionSupportCallback {
        override fun onSupportResult(support: RecognitionSupport) {
          if (!isCurrent()) return
          val choice =
            chooseOnDeviceDictationLanguage(
              requestedTag = requestedTag,
              installed = support.installedOnDeviceLanguages,
              pending = support.pendingOnDeviceLanguages,
              supported = support.supportedOnDeviceLanguages,
            )
          when (choice) {
            is OnDeviceDictationLanguage.Listen -> {
              choice.downloadRequestedTag?.let { requestModelDownload(active, it) }
              listen(choice.languageTag)
            }

            is OnDeviceDictationLanguage.Downloading -> {
              val download =
                when {
                  !choice.requestDownload -> ChatDictationLanguageDownload.Pending
                  requestModelDownload(active, choice.languageTag) -> ChatDictationLanguageDownload.Requested
                  else -> ChatDictationLanguageDownload.NotRequested
                }
              emit(ChatDictationRecognitionEvent.LanguageNotInstalled(download))
            }

            OnDeviceDictationLanguage.Unsupported -> {
              emit(ChatDictationRecognitionEvent.Error(SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED))
            }
          }
        }

        override fun onError(error: Int) {
          // Support could not be checked; try the requested language as before.
          listen(requestedTag)
        }
      }
    try {
      active.checkRecognitionSupport(recognitionIntent(requestedTag), appContext.mainExecutor, callback)
    } catch (_: Throwable) {
      listen(requestedTag)
    }
  }

  private fun recognitionIntent(languageTag: String): Intent =
    Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
      putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
      putExtra(RecognizerIntent.EXTRA_LANGUAGE, languageTag)
      putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
      putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
      putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 3)
      putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, appContext.packageName)
    }

  /** Returns whether a download has been requested for [languageTag] in this session. */
  @RequiresApi(Build.VERSION_CODES.TIRAMISU)
  private fun requestModelDownload(
    active: SpeechRecognizer,
    languageTag: String,
  ): Boolean {
    // Ask once per language; a pending download then shows up in the support lists.
    val key = dictationLocale(languageTag).toLanguageTag()
    if (key in requestedModelDownloads) return true
    val requested = runCatching { active.triggerModelDownload(recognitionIntent(languageTag)) }.isSuccess
    if (requested) requestedModelDownloads += key
    return requested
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
    val active = recognizer ?: return
    recognizer = null
    runCatching { active.cancel() }
    // SpeechRecognizer queues requests such as triggerModelDownload on the main looper
    // and dispatches them against its service; destroying it synchronously clears that
    // service first (an uncaught NullPointerException on Android 13). Destroy after
    // already-queued work instead.
    mainHandler.post { runCatching { active.destroy() } }
  }
}

internal class ChatDictationController(
  private val recognizer: ChatDictationRecognizer,
  private val requestPermission: suspend () -> Boolean,
  private val acquireMic: () -> Boolean,
  private val releaseMic: () -> Unit,
  private val scheduleTimeout: ChatDictationTimeoutScheduler,
) {
  private val lock = Any()
  private val _state = MutableStateFlow<ChatDictationState>(ChatDictationState.Idle)
  val state: StateFlow<ChatDictationState> = _state.asStateFlow()
  private val _partialTranscript = MutableStateFlow("")
  val partialTranscript: StateFlow<String> = _partialTranscript.asStateFlow()

  private var pendingPermission: ComposerMicPermission? = null
  private var completion: CompletableDeferred<String?>? = null
  private var ownsMic = false
  private var generation = 0L
  private var cancelFinalResultTimeout: (() -> Unit)? = null

  suspend fun start(): String? {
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
        CompletableDeferred<String?>().also {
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
            armFinalResultTimeoutLocked(generation)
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
          if (operation == generation && _state.value.isActive) {
            _state.value = ChatDictationState.Transcribing
            armFinalResultTimeoutLocked(operation)
          }
        }
      }

      is ChatDictationRecognitionEvent.PartialTranscript -> {
        synchronized(lock) {
          if (operation == generation && _state.value.isActive) _partialTranscript.value = event.text.trim()
        }
      }

      is ChatDictationRecognitionEvent.Transcript -> {
        settle(operation, ChatDictationState.Idle, event.text, requireCompletion = true)
      }

      is ChatDictationRecognitionEvent.Error -> {
        fail(operation, dictationFailureForError(event.code))
      }

      is ChatDictationRecognitionEvent.LanguageNotInstalled -> {
        fail(operation, dictationFailureForMissingLanguage(event.download))
      }
    }
  }

  private fun fail(
    operation: Long,
    reason: ChatDictationFailure,
  ) = settle(operation, ChatDictationState.Failure(reason))

  // The platform recognizer normally answers a stop with onResults or onError. Some
  // on-device services never do (for example while a language model is missing), which
  // left the composer spinning forever. Keep what was heard, or fail visibly.
  private fun armFinalResultTimeoutLocked(operation: Long) {
    if (cancelFinalResultTimeout != null) return
    cancelFinalResultTimeout =
      scheduleTimeout(CHAT_DICTATION_FINAL_RESULT_TIMEOUT_MS) { finalResultTimedOut(operation) }
  }

  private fun finalResultTimedOut(operation: Long) {
    val heard =
      synchronized(lock) {
        if (operation != generation || _state.value !is ChatDictationState.Transcribing) return
        _partialTranscript.value
      }
    if (heard.isNotEmpty()) {
      settle(operation, ChatDictationState.Idle, heard, requireCompletion = true)
    } else {
      fail(operation, ChatDictationFailure.TimedOut)
    }
  }

  private fun settle(
    operation: Long?,
    nextState: ChatDictationState,
    transcript: String? = null,
    requireCompletion: Boolean = false,
  ) {
    val permission: ComposerMicPermission?
    val pending =
      synchronized(lock) {
        if (operation != null && operation != generation) return
        generation += 1
        cancelFinalResultTimeout?.invoke()
        cancelFinalResultTimeout = null
        if (requireCompletion && completion == null) return
        permission = pendingPermission
        pendingPermission = null
        completion.also {
          completion = null
          _partialTranscript.value = ""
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
    pending?.complete(transcript?.trim()?.takeIf(String::isNotEmpty))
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

    SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE -> ChatDictationFailure.LanguageNotInstalled

    SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED -> ChatDictationFailure.LanguageUnsupported

    // The recognition service dropped the connection; a retry normally succeeds.
    SpeechRecognizer.ERROR_SERVER_DISCONNECTED -> ChatDictationFailure.Generic

    else -> ChatDictationFailure.Generic
  }

internal fun dictationFailureForMissingLanguage(download: ChatDictationLanguageDownload): ChatDictationFailure =
  when (download) {
    ChatDictationLanguageDownload.Pending -> ChatDictationFailure.LanguageDownloading
    ChatDictationLanguageDownload.Requested -> ChatDictationFailure.LanguageDownloadRequested
    ChatDictationLanguageDownload.NotRequested -> ChatDictationFailure.LanguageNotInstalled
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
        scheduleTimeout = mainThreadDictationTimeoutScheduler(),
      )
    }
  DisposableEffect(controller, lifecycleOwner) {
    val observer =
      LifecycleEventObserver { _, event ->
        if (event == Lifecycle.Event.ON_STOP) controller.cancel()
      }
    lifecycleOwner.lifecycle.addObserver(observer)
    onDispose {
      lifecycleOwner.lifecycle.removeObserver(observer)
      controller.destroy()
    }
  }
  return controller
}

private fun mainThreadDictationTimeoutScheduler(): ChatDictationTimeoutScheduler {
  val handler = Handler(Looper.getMainLooper())
  return { delayMillis, action ->
    val runnable = Runnable(action)
    handler.postDelayed(runnable, delayMillis)
    val cancel: () -> Unit = { handler.removeCallbacks(runnable) }
    cancel
  }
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
      nativeString("Dictation")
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
        dictationEnabled || voiceNoteEnabled -> ClawTheme.colors.textMuted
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
            ChatDictationState.Starting, ChatDictationState.Transcribing -> Icons.Default.Close
            ChatDictationState.Listening -> Icons.Default.Stop
            else -> Icons.Outlined.MicNone
          },
        contentDescription = dictationActionLabel,
        modifier = Modifier.size(20.dp),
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
      ChatDictationFailure.LanguageNotInstalled -> nativeString("On-device speech recognition for your language is not installed on this phone.")
      ChatDictationFailure.LanguageDownloadRequested -> nativeString("On-device speech recognition for your language is not installed yet. OpenClaw asked Android to download it; try again later.")
      ChatDictationFailure.LanguageDownloading -> nativeString("Android is downloading on-device speech recognition for your language. Try again when it finishes.")
      ChatDictationFailure.LanguageUnsupported -> nativeString("On-device speech recognition does not support your phone's language.")
      ChatDictationFailure.PermissionRequired -> nativeString("Microphone permission is required.")
      ChatDictationFailure.Busy -> nativeString("Microphone is busy. Stop other recording and try again.")
      ChatDictationFailure.Network -> nativeString("Speech recognition lost its connection. Tap the microphone to try again.")
      ChatDictationFailure.NoSpeech -> nativeString("No speech detected. Tap the microphone and try again.")
      ChatDictationFailure.TimedOut -> nativeString("Speech recognition did not finish. Tap the microphone to try again.")
      ChatDictationFailure.Generic -> nativeString("Dictation failed. Tap the microphone to try again.")
    }
  Text(text = message, style = ClawTheme.type.caption, color = ClawTheme.colors.danger)
}
