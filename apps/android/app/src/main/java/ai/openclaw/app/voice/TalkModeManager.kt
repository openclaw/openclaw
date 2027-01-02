package ai.openclaw.app.voice

import ai.openclaw.app.asJsonStringOrNull
import ai.openclaw.app.asObjectOrNull
import ai.openclaw.app.gateway.ChatSendAck
import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayRequestNotEnqueued
import ai.openclaw.app.gateway.GatewayRequestRejected
import ai.openclaw.app.gateway.GatewaySession
import ai.openclaw.app.gateway.TalkSessionCancelOutputResult
import ai.openclaw.app.gateway.TalkSessionCloseDisposition
import ai.openclaw.app.gateway.chatSendAckHistorySinceSeconds
import ai.openclaw.app.gateway.parseChatSendAck
import ai.openclaw.app.hasPermission
import ai.openclaw.app.i18n.LocaleResolvingStateFlow
import ai.openclaw.app.i18n.NativeText
import ai.openclaw.app.i18n.joinedNativeText
import ai.openclaw.app.i18n.nativeText
import ai.openclaw.app.i18n.resolveNativeText
import ai.openclaw.app.node.parseJsonBooleanFlag
import ai.openclaw.app.node.parseJsonDouble
import ai.openclaw.app.node.parseJsonParamsObject
import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.util.Base64
import android.util.Log
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.supervisorScope
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.yield
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import java.util.LinkedHashMap
import java.util.Locale
import java.util.UUID
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import kotlin.coroutines.coroutineContext

data class TalkPttStartPayload(
  val captureId: String,
) {
  fun toJson(): String = """{"captureId":"$captureId"}"""
}

data class TalkPttStopPayload(
  val captureId: String,
  val transcript: String?,
  val status: String,
) {
  fun toJson(): String =
    buildJsonObject {
      put("captureId", JsonPrimitive(captureId))
      if (transcript != null) {
        put("transcript", JsonPrimitive(transcript))
      }
      put("status", JsonPrimitive(status))
    }.toString()
}

internal sealed interface TalkPttOnceStart {
  data class Busy(
    val payload: TalkPttStopPayload,
  ) : TalkPttOnceStart

  data class Started(
    val captureId: String,
    val completion: CompletableDeferred<TalkPttStopPayload>,
  ) : TalkPttOnceStart
}

internal suspend fun requestPhoneRealtimeSessionWithLanguageFallback(
  language: String?,
  request: suspend (language: String?) -> String,
): String =
  try {
    request(language)
  } catch (err: GatewayRequestRejected) {
    if (language == null || !err.gatewayError.isUnsupportedSessionLanguageParam()) {
      throw err
    }
    request(null)
  }

private enum class TalkStatusState {
  Off,
  Active,
  TalkFailure,
}

private class TalkStatusOwner(
  val responseTurnId: String? = null,
)

private data class TalkStatus(
  val text: NativeText,
  val state: TalkStatusState,
  val awaitingAgent: Boolean = false,
  val owner: TalkStatusOwner = TalkStatusOwner(),
  val route: TalkModeRoute? = null,
  val failureAcknowledged: Boolean = false,
  val turnFailure: TalkTurnFailure? = null,
  val connecting: Boolean = false,
)

/** A failed native Talk turn; its identity is the notice owner. */
private class TalkTurnFailure(
  val text: NativeText,
  val unspokenReply: String? = null,
)

private val TalkModeRoute.description: NativeText?
  get() =
    when (this) {
      TalkModeRoute.RealtimeRelay -> null
      TalkModeRoute.NativeConfigured -> nativeText("Native Talk: using device speech recognition and configured Talk voice.")
      TalkModeRoute.NativeAndroidFallback -> nativeText("Native Talk: Gateway did not advertise GPT-Live relay support; using device speech recognition and configured Talk voice.")
      TalkModeRoute.NativeGatewayFallback -> nativeText("Native Talk: Gateway relay is unavailable for this configuration; using device speech recognition and configured Talk voice.")
    }

/** Identity is the failure's status owner, retained across its relay close event. */
internal data class TalkFailureNotice(
  val text: String,
  val owner: Any,
  /** False when only one reply failed and the conversation can continue. */
  val endedTalk: Boolean,
  /** A completed reply whose audio could not play. */
  val unspokenReply: String? = null,
)

internal enum class TalkPhase { Starting, Listening, Waiting, Speaking }

/** What the current Talk conversation shows. [words] never carries text from an earlier conversation. */
internal data class TalkPresentation(
  val phase: TalkPhase = TalkPhase.Starting,
  val turnBased: Boolean = false,
  val words: String = "",
)

private data class TalkConfigCache(
  val value: TalkModeGatewayConfigState = TalkModeGatewayConfigParser.parse(null),
  val loaded: Boolean = false,
)

private sealed interface PushToTalkRecognitionRung {
  val candidate: PushToTalkRecognitionCandidate

  data class RawAudioSegmented(
    val source: SpeechRecognitionAudioSource,
  ) : PushToTalkRecognitionRung {
    override val candidate = PushToTalkRecognitionCandidate.RawAudioSegmented
  }

  data object SilenceSegmented : PushToTalkRecognitionRung {
    override val candidate = PushToTalkRecognitionCandidate.SilenceSegmented
  }

  data object RestartingSingleSession : PushToTalkRecognitionRung {
    override val candidate = PushToTalkRecognitionCandidate.RestartingSingleSession
  }
}

class TalkModeManager internal constructor(
  private val context: Context,
  private val scope: CoroutineScope,
  private val session: GatewaySession,
  private val isConnected: () -> Boolean,
  private val gatewayStableId: () -> String? = { null },
  private val preferredAudioInputDevice: () -> String? = { null },
  private val onAppliedAudioInputChanged: (String?) -> Unit = {},
  private val onBeforeSpeak: suspend () -> Unit = {},
  private val onAfterSpeak: suspend () -> Unit = {},
  private val captureRelayStopNotification: () -> ((isCurrent: () -> Boolean) -> Unit) = { {} },
  private val talkSpeakClient: TalkSpeechSynthesizing = TalkSpeakClient(requestDetailed = session::requestDetailed),
  private val talkAudioPlayer: TalkAudioPlaying = TalkAudioPlayer(context),
  private val isChimeEnabled: (TalkChime) -> Boolean = { false },
  private val playChime: suspend (TalkChime, Boolean) -> Unit = TalkChimePlayer(context)::play,
  private val realtimeCaptureDispatcher: CoroutineDispatcher = Dispatchers.IO,
  private val realtimePlaybackDispatcher: CoroutineDispatcher = Dispatchers.IO,
) {
  companion object {
    private const val tag = "TalkMode"
    private const val realtimeSampleRateHz = 24_000
    private const val realtimeAudioFrameMs = 100
    private const val chatFinalWaitMs = 45_000L
    private const val maxCachedRunCompletions = 128
    private const val realtimeUserFinalRewriteGraceMs = 1_500L
    private const val pushToTalkReleaseGraceMs = 5_000L
    private const val pushToTalkReleaseDrainTimeoutMs = 6_000L
    private const val pushToTalkRestartDelayMs = 200L
  }

  private val mainHandler = Handler(Looper.getMainLooper())
  private var gatewayWorkJob = SupervisorJob()
  private var gatewayWorkScope = CoroutineScope(scope.coroutineContext + gatewayWorkJob)
  private val gatewayGeneration = AtomicLong()
  private val configCache = AtomicReference(TalkConfigCache())
  private val configReloadMutex = Mutex()

  init {
    scope.coroutineContext[Job]?.invokeOnCompletion { gatewayWorkJob.cancel() }
  }

  private val json = Json { ignoreUnknownKeys = true }
  private val _isEnabled = MutableStateFlow(false)
  val isEnabled: StateFlow<Boolean> = _isEnabled

  private val _isMicrophoneMuted = MutableStateFlow(false)
  val isMicrophoneMuted: StateFlow<Boolean> = _isMicrophoneMuted
  private val microphoneGeneration = AtomicLong()

  private val _isListening = MutableStateFlow(false)
  val isListening: StateFlow<Boolean> = _isListening

  private val _isSpeaking = MutableStateFlow(false)
  val isSpeaking: StateFlow<Boolean> = _isSpeaking

  private val playbackLock = Any()
  private var currentVoice: Pair<String, String>? = null

  private val status = MutableStateFlow(TalkStatus(text = nativeText("Off"), state = TalkStatusState.Off))
  private val currentStatus: TalkStatus get() = status.value
  val statusText: StateFlow<String> =
    LocaleResolvingStateFlow(status) {
      joinedNativeText(" — ", listOfNotNull(it.text, it.route?.description)).resolveNativeText()
    }
  val awaitingAgent: StateFlow<Boolean> = LocaleResolvingStateFlow(status) { it.awaitingAgent }

  /** The current unacknowledged failure; dismissal leaves the diagnostic status intact. */
  internal val failureNotice: StateFlow<TalkFailureNotice?> =
    LocaleResolvingStateFlow(status) { status ->
      if (status.state == TalkStatusState.TalkFailure && !status.failureAcknowledged) {
        TalkFailureNotice(status.text.resolveNativeText(), status.owner, endedTalk = true)
      } else {
        status.turnFailure?.let { TalkFailureNotice(it.text.resolveNativeText(), it, endedTalk = false, unspokenReply = it.unspokenReply) }
      }
    }

  private fun setStatus(
    text: NativeText,
    state: TalkStatusState = TalkStatusState.Active,
    awaitingAgent: Boolean = false,
    route: TalkModeRoute? = currentStatus.route,
  ) {
    setStatus(TalkStatus(text = text, state = state, awaitingAgent = awaitingAgent, route = route))
  }

  private fun setStatus(next: TalkStatus) {
    status.update { current ->
      when {
        next.state != TalkStatusState.Active -> next.copy(route = null)

        // Resumed listening keeps a failed turn's notice until the next turn starts or it is dismissed.
        !next.awaitingAgent && next.turnFailure == null -> next.copy(turnFailure = current.turnFailure)

        else -> next
      }
    }
  }

  internal fun reportUnsupportedConversation() {
    setTalkFailure(nativeText("Select an agent conversation to start Talk."))
  }

  private fun setTalkFailure(text: NativeText) {
    setStatus(text, state = TalkStatusState.TalkFailure)
  }

  private fun setTurnFailure(
    text: NativeText,
    unspokenReply: String? = null,
  ) {
    setStatus(TalkStatus(text = text, state = TalkStatusState.Active, route = currentStatus.route, turnFailure = TalkTurnFailure(text, unspokenReply)))
  }

  /** Dismisses this failure across Chat recreation while retaining its terminal status. */
  internal fun acknowledgeFailure(notice: TalkFailureNotice) {
    synchronized(realtimeCapturePauseLock) {
      status.update { current ->
        if (current.state == TalkStatusState.TalkFailure && current.owner === notice.owner) {
          current.copy(failureAcknowledged = true)
        } else if (current.turnFailure === notice.owner) {
          current.copy(turnFailure = null)
        } else {
          current
        }
      }
    }
  }

  private val _conversation = MutableStateFlow<List<VoiceConversationEntry>>(emptyList())
  val conversation: StateFlow<List<VoiceConversationEntry>> = _conversation

  // Turn-based recognition publishes words before the silence monitor submits them as a turn.
  private val liveTranscript = MutableStateFlow("")

  internal val presentation: Flow<TalkPresentation> =
    combine(status, _isSpeaking, _conversation, liveTranscript) { status, speaking, conversation, live ->
      val phase =
        when {
          speaking -> TalkPhase.Speaking
          status.state != TalkStatusState.Active || status.connecting -> TalkPhase.Starting
          status.awaitingAgent -> TalkPhase.Waiting
          else -> TalkPhase.Listening
        }

      fun lastWords(role: VoiceConversationRole) = conversation.lastOrNull { it.role == role }?.text.orEmpty()
      TalkPresentation(
        phase = phase,
        turnBased = status.route != null && status.route != TalkModeRoute.RealtimeRelay,
        words =
          when (phase) {
            TalkPhase.Starting -> ""
            TalkPhase.Listening -> live.ifBlank { conversation.lastOrNull()?.text.orEmpty() }
            TalkPhase.Waiting -> lastWords(VoiceConversationRole.User)
            TalkPhase.Speaking -> lastWords(VoiceConversationRole.Assistant)
          },
      )
    }.distinctUntilChanged()

  private var recognizer: SpeechRecognizer? = null
  private var nativeMuteCompletion: CompletableDeferred<Unit>? = null
  private var restartJob: Job? = null
  private var stopRequested = false

  @Volatile private var listeningMode = false
  private var activePttCaptureId: String? = null
  private var pttAutoStopEnabled = false
  private var pttTimeoutJob: Job? = null
  private var pttCompletion: CompletableDeferred<TalkPttStopPayload>? = null
  private var pttRecognitionRung: PushToTalkRecognitionRung? = null
  private var pttReleaseCompletion: CompletableDeferred<Unit>? = null

  // Native Talk and PTT exclusively own these segments until the turn ends or is retired.
  private val pttFinalSegments = mutableListOf<String>()
  private var pttLivePartial = ""

  private var silenceJob: Job? = null
  private val silenceWindowMs get() = configCache.get().value.silenceTimeoutMs
  private var lastHeardAtMs: Long? = null
  private var lastSpokenText: String? = null

  // Interrupt-on-speech is disabled by default: starting a SpeechRecognizer during
  // TTS creates an audio session conflict on some OEMs. Can be enabled via gateway talk config.
  private val interruptOnSpeech get() = configCache.get().value.interruptOnSpeech ?: false

  @Volatile private var mainSessionKey: String = "main"

  @Volatile private var enabledSessionKey: String? = null

  @Volatile private var selectedChatKey: String? = null

  @Volatile private var resolvedCallKey: String? = null

  @Volatile private var nativeCallKeyChecked = false

  private val callSessionKey get() = if (_isEnabled.value) enabledSessionKey ?: mainSessionKey else mainSessionKey
  private val nativeSessionKey get() = if (finishingPttCaptureId != null) mainSessionKey else callSessionKey
  private val speechLocale get() = configCache.get().value.speechLocale
  private val realtimeRelayModelSupported get() = configCache.get().value.realtimeRelayModelSupported

  @Volatile private var pendingRunId: String? = null
  private var pendingFinal: CompletableDeferred<Boolean>? = null
  private val completedRunsLock = Any()
  private val completedRunStates = LinkedHashMap<String, Boolean>()
  private val completedRunTexts = LinkedHashMap<String, String>()

  // Belongs to the logical call, not an individual recognizer, turn or relay.
  // These fields are owned by realtimeCapturePauseLock.
  private var callReachedListening = false
  private var nativeReplyFinished = false

  @Volatile private var chimeJob: Job? = null
  private val startGeneration = AtomicLong(0L)
  private var relayStopNotification: ((() -> Boolean) -> Unit) = {}
  private val audioInputGeneration = AtomicLong(0L)

  @Volatile private var realtimeSessionId: String? = null
  private var realtimeSessionKey: String? = null
  private var realtimeRequestLease: GatewaySession.RequestLease? = null
  private var realtimeVoiceChange: RealtimeVoiceChange? = null

  private class RealtimeVoiceChange(
    val id: String,
    val originalSessionId: String,
    val sessionKey: String,
    val voice: String,
    val lease: GatewaySession.RequestLease,
    val generation: Long,
    val gatewayGeneration: Long,
  ) {
    var replacementSessionId: String? = null
  }

  private var realtimeCaptureJob: Job? = null
  private var realtimeCaptureReady: Deferred<Unit>? = null
  private var realtimeAppendJob: Job? = null
  private val realtimeCapturePauseLock = Any()
  internal val audioRetirement = AudioRetirement(scope)

  private class RealtimeCaptureChanged : CancellationException("Microphone changed before voice confirmation")

  @Volatile private var realtimeCapturePause: RealtimeCapturePause? = null

  private val finishingPttLock = Any()

  @Volatile private var finishingPttCaptureId: String? = null

  @Volatile private var finishingPttJob: Job? = null

  private val realtimeAgentCoordinator =
    RealtimeAgentCoordinator(
      parentScope = scope,
      requestGateway = ::requestGateway,
      onWorking = { session ->
        synchronized(realtimeCapturePauseLock) {
          if (realtimeSessionId == session.relaySessionId) {
            setStatus(nativeText("Thinking…"), awaitingAgent = true)
          }
        }
      },
      onError = { _, message -> Log.w(tag, message) },
      onUnhandledCompletion = { completion ->
        handleNonRealtimeAgentChatEvent(
          sessionKey = completion.sessionKey,
          runId = completion.runId,
          state = completion.state,
          message = completion.message,
        )
      },
    )
  private var realtimeUserEntryId: String? = null
  private var realtimeUserEntryAwaitingFinalStartedAtMs: Long? = null
  private var realtimeAssistantEntryId: String? = null

  @Volatile private var realtimeAudioInput: AndroidAudioInputSession? = null

  @Volatile private var localMediaPlaybackActive = false

  @Volatile private var realtimePlayoutSession: RealtimePlayout.Session? = null
  private val realtimePlayoutDelegate =
    lazy {
      RealtimePlayout(scope, realtimePlaybackDispatcher, realtimeSampleRateHz) { realtimeAudioInput?.playbackGain ?: 1f }
    }
  private val realtimePlayout by realtimePlayoutDelegate

  @Volatile private var pendingRealtimeOutputClear: CompletableDeferred<String?>? = null

  private data class RealtimeOutputTurn(
    val id: String?,
    val statusOwner: TalkStatusOwner,
  )

  @Volatile private var realtimeOutputTurn: RealtimeOutputTurn? = null
  private val realtimeOutputCancellationMutex = Mutex()

  @Volatile
  private var realtimeOutputSuppressed = false

  @Volatile
  private var playbackEnabled = true
  private val playbackGeneration = AtomicLong(0L)

  private enum class PlaybackPhase {
    Preparing,
    Playing,
  }

  private data class PlaybackLease(
    val token: Long,
    val job: Job,
    var phase: PlaybackPhase = PlaybackPhase.Preparing,
    var releaseAudioFocus: (() -> Unit)? = null,
  )

  private var localPlayback: PlaybackLease? = null
  private var realtimePlaying = false
  private val systemSpeech = SystemSpeechSpeaker(context)

  fun setMainSessionKey(sessionKey: String?) {
    val trimmed = sessionKey?.trim().orEmpty()
    if (trimmed.isEmpty()) return
    synchronized(realtimeCapturePauseLock) { mainSessionKey = trimmed }
  }

  fun setEnabled(
    enabled: Boolean,
    sessionKey: String? = null,
    selectedKey: String? = null,
  ) {
    synchronized(realtimeCapturePauseLock) {
      if (_isEnabled.value == enabled) return
      resolvedCallKey = null
      nativeCallKeyChecked = false
      selectedChatKey = selectedKey?.takeUnless { it.equals("global", true) || it.equals("main", true) || it == sessionKey }
      enabledSessionKey = sessionKey?.trim()?.takeIf { it.isNotEmpty() }
      if (enabled) {
        finishChimesLocked()
        _conversation.value = emptyList()
        liveTranscript.value = ""
      }
      _isEnabled.value = enabled
    }
    if (enabled) {
      Log.d(tag, "enabled")
      start()
    } else {
      Log.d(tag, "disabled")
      stop(TalkSessionCloseDisposition.Abort, userEndedTalk = true)
    }
  }

  /** Mutes input only: the call, submitted work, and assistant playback keep their owners. */
  fun setMicrophoneMuted(muted: Boolean) {
    synchronized(realtimeCapturePauseLock) {
      if (_isMicrophoneMuted.value == muted) return
      _isMicrophoneMuted.value = muted
      // Invalidate both queued PCM and a read spanning either toggle. Neither may
      // replay pre-mute background audio when the user unmutes again.
      microphoneGeneration.incrementAndGet()
      if (!_isEnabled.value) return
      if (muted) {
        if (nativeMuteCompletion != null || pttReleaseCompletion != null) return
        val pttCaptureId = activePttCaptureId
        val nativeRecognizer = recognizer?.takeIf { realtimeSessionId == null && _isListening.value && pttCaptureId == null }
        if (nativeRecognizer != null) {
          finishNativeRecognitionOnMute(nativeRecognizer)
          return
        }
        _isListening.value = false
        retireRecognizer()
        if (pttCaptureId != null) {
          closePushToTalkRung()
          gatewayWorkScope.launch { endPushToTalk(pttCaptureId) }
          return
        }
        // A native silence job may already own a submitted turn; never cancel it.
      } else if (realtimeSessionId != null && realtimeCapturePause == null) {
        _isListening.value = !_isMicrophoneMuted.value
      } else if (listeningMode && !currentStatus.awaitingAgent && !_isSpeaking.value && activePttCaptureId == null && chimeJob == null) {
        start()
      }
    }
  }

  private fun finishNativeRecognitionOnMute(owner: SpeechRecognizer) {
    listeningMode = false
    _isListening.value = false
    restartJob?.cancel()
    restartJob = null
    silenceJob?.cancel()
    val completion = CompletableDeferred<Unit>()
    nativeMuteCompletion = completion
    // Keep the current callback owner until the speech service emits its final
    // hypothesis. Destroying it here discards words not yet present in the partial.
    val stopListening =
      Runnable {
        synchronized(realtimeCapturePauseLock) {
          if (nativeMuteCompletion !== completion || recognizer !== owner) return@Runnable
          runCatching { owner.stopListening() }.onFailure { completion.complete(Unit) }
        }
      }
    if (Looper.myLooper() == mainHandler.looper) {
      stopListening.run()
    } else if (!mainHandler.post(stopListening)) {
      completion.complete(Unit)
    }
    silenceJob =
      gatewayWorkScope.launch(start = CoroutineStart.LAZY) {
        withContext(Dispatchers.Main) {
          if (nativeMuteCompletion !== completion || recognizer !== owner) return@withContext
          withTimeoutOrNull(pushToTalkReleaseGraceMs) { completion.await() }
          val transcript =
            synchronized(realtimeCapturePauseLock) {
              if (nativeMuteCompletion !== completion || recognizer !== owner) return@withContext
              nativeMuteCompletion = null
              val text = PushToTalkTranscriptMerger.merge(pttFinalSegments, pttLivePartial)
              retireRecognizer()
              clearRecognizedTranscript()
              text
            }
          if (transcript.isNotEmpty()) {
            finalizeTranscript(transcript)
          } else if (_isEnabled.value && !stopRequested) {
            start()
          }
        }
      }
    silenceJob?.start()
  }

  /**
   * Stops continuous, one-shot, or push-to-talk capture regardless of the enabled flag.
   * Cleanup preserves accepted work; only an explicit user Stop passes Abort.
   */
  fun stopAllCapture(
    failure: NativeText? = null,
    disposition: TalkSessionCloseDisposition = TalkSessionCloseDisposition.Detach,
    userEndedTalk: Boolean = false,
  ) {
    _isEnabled.value = false
    stop(disposition, userEndedTalk = userEndedTalk && failure == null)
    failure?.let(::setTalkFailure)
  }

  /** Cancels work carrying voice/session data before a replacement gateway can connect. */
  fun onGatewayScopeChanging() {
    synchronized(realtimeCapturePauseLock) {
      gatewayGeneration.incrementAndGet()
      finishChimesLocked()
      stopRealtimeRelay(closeSession = false)
    }
    realtimeAgentCoordinator.resetTransport()
    configCache.set(TalkConfigCache())
    synchronized(playbackLock) { currentVoice = null }
    gatewayWorkJob.cancel()
    gatewayWorkJob = SupervisorJob()
    gatewayWorkScope = CoroutineScope(scope.coroutineContext + gatewayWorkJob)
    _conversation.value = emptyList()
  }

  private suspend fun requestGateway(
    method: String,
    paramsJson: String?,
    timeoutMs: Long = 15_000,
  ): String {
    val gatewayId = gatewayStableId()?.trim()?.takeIf { it.isNotEmpty() }
    return if (gatewayId == null) {
      session.request(method, paramsJson, timeoutMs)
    } else {
      session.requestForEndpoint(gatewayId, method, paramsJson, timeoutMs)
    }
  }

  internal val activePushToTalkCaptureId: String?
    get() = activePttCaptureId

  internal val finishingPushToTalkCaptureId: String?
    get() = finishingPttCaptureId

  suspend fun beginPushToTalk(
    allowNewCapture: Boolean,
    canStartCapture: () -> Boolean = { true },
  ): TalkPttStartPayload =
    startPushToTalk(
      allowNewCapture = allowNewCapture,
      canStartCapture = canStartCapture,
      completion = null,
    ).let { TalkPttStartPayload(it.captureId) }

  private data class PushToTalkStartResult(
    val captureId: String,
    val started: Boolean,
  )

  private data class ClearedPushToTalkCapture(
    val transcript: String,
    val completion: CompletableDeferred<TalkPttStopPayload>?,
  )

  private data class RealtimeCapturePause(
    // Null while relay creation is still in flight. Keeping the PTT turn here
    // prevents a late relay response from opening a second microphone capture.
    val sessionId: String?,
    val pttCaptureId: String,
    val restartRelay: Boolean = false,
  )

  private enum class RealtimeCaptureResume {
    Restart,
    Disconnected,
  }

  private suspend fun startPushToTalk(
    allowNewCapture: Boolean,
    canStartCapture: () -> Boolean,
    completion: CompletableDeferred<TalkPttStopPayload>?,
    autoStopAfterMs: Long? = null,
  ): PushToTalkStartResult {
    if (!allowNewCapture) {
      // A background retry may reconcile an existing capture, but must never create one.
      return activePttCaptureId
        ?.let { PushToTalkStartResult(it, started = false) }
        ?: throw IllegalStateException("NODE_BACKGROUND_UNAVAILABLE: command requires foreground")
    }
    check(!_isEnabled.value || !_isMicrophoneMuted.value) { "Talk microphone is muted" }
    // PTT begin is idempotent so gateway retries don't start multiple recognizers.
    activePttCaptureId?.let {
      if (pttReleaseCompletion == null) {
        return PushToTalkStartResult(it, started = false)
      }
    }
    finishingPttCaptureId?.let {
      throw IllegalStateException("PTT_BUSY: previous push-to-talk turn is still finishing")
    }
    if (!isConnected()) {
      setStatus(nativeText("Gateway not connected"))
      throw IllegalStateException("UNAVAILABLE: Gateway not connected")
    }

    if (!context.hasPermission(Manifest.permission.RECORD_AUDIO)) {
      setStatus(nativeText("Microphone permission required"))
      throw IllegalStateException("MIC_PERMISSION_REQUIRED: grant Microphone permission")
    }
    if (!SpeechRecognizer.isRecognitionAvailable(context)) {
      setStatus(nativeText("Speech recognizer unavailable"))
      throw IllegalStateException("UNAVAILABLE: Speech recognizer unavailable")
    }

    val captureId = UUID.randomUUID().toString()
    val captureGeneration = startGeneration.get()
    return try {
      withContext(Dispatchers.Main) {
        val hasPendingRelease = pttReleaseCompletion != null
        if (hasPendingRelease) {
          drainPushToTalkReleaseBeforeBegin()
        }
        activePttCaptureId?.let {
          if (!hasPendingRelease) {
            return@withContext PushToTalkStartResult(it, started = false)
          }
        }
        finishingPttCaptureId?.let {
          throw IllegalStateException("PTT_BUSY: previous push-to-talk turn is still finishing")
        }
        if (captureGeneration != startGeneration.get() || !canStartCapture()) {
          throw IllegalStateException("NODE_BACKGROUND_UNAVAILABLE: command requires foreground")
        }
        cancelActivePlayback()
        // Capture outside pauseLock: Gateway enqueue takes its lifecycle lock before this owner lock.
        val lease = session.captureRequestLease(gatewayStableId())
        val finishPause =
          synchronized(realtimeCapturePauseLock) {
            check(!_isEnabled.value || !_isMicrophoneMuted.value) { "Talk microphone is muted" }
            if (captureGeneration != startGeneration.get() || !canStartCapture()) {
              throw IllegalStateException("NODE_BACKGROUND_UNAVAILABLE: command requires foreground")
            }
            pttTimeoutJob?.cancel()
            pttTimeoutJob = null
            pttAutoStopEnabled = false
            silenceJob?.cancel()
            silenceJob = null
            listeningMode = false
            _isListening.value = false
            stopRequested = false
            retireRecognizer()
            closePushToTalkRung()
            pttReleaseCompletion = null
            clearRecognizedTranscript()
            activePttCaptureId = captureId
            pttCompletion = completion
            prepareRealtimeCapturePause(captureId, lease)
          }
        try {
          // PTT owns the microphone until its turn finishes. Waiting here prevents
          // SpeechRecognizer from racing the realtime AudioRecord teardown.
          withContext(NonCancellable) {
            finishPause()
          }
          synchronized(realtimeCapturePauseLock) {
            if (
              activePttCaptureId != captureId ||
              captureGeneration != startGeneration.get() ||
              !canStartCapture() ||
              (_isEnabled.value && _isMicrophoneMuted.value) ||
              stopRequested
            ) {
              throw IllegalStateException("NODE_BACKGROUND_UNAVAILABLE: command requires foreground")
            }
            recognizer =
              SpeechRecognizer.createSpeechRecognizer(context).also {
                it.setRecognitionListener(recognitionListener(captureId, it))
              }
            startPushToTalkRecognition(captureId)
            if (autoStopAfterMs != null) {
              pttAutoStopEnabled = true
              // Install one-shot jobs before yielding to lifecycle changes. Otherwise a
              // background stop can run between capture startup and job registration.
              startSilenceMonitor(captureId)
              pttTimeoutJob =
                gatewayWorkScope.launch {
                  delay(autoStopAfterMs)
                  if (pttAutoStopEnabled) {
                    endPushToTalk(captureId)
                  }
                }
            }
          }
        } catch (err: Throwable) {
          if (clearPushToTalkRecognition(captureId) != null) {
            synchronized(realtimeCapturePauseLock) {
              if (captureGeneration == startGeneration.get()) {
                setStatus(if (_isEnabled.value) nativeText("Listening") else nativeText("Ready"))
              }
            }
            resumeRealtimeCaptureAfterPushToTalk(captureId)
          }
          completion?.cancel()
          throw err
        }
        PushToTalkStartResult(captureId, started = true)
      }
    } catch (err: Throwable) {
      withContext(NonCancellable) {
        cancelPushToTalk(captureId)
      }
      throw err
    }
  }

  /** Stops push-to-talk capture and queues the transcript for gateway chat. */
  suspend fun endPushToTalk(): TalkPttStopPayload {
    val captureId = activePttCaptureId ?: UUID.randomUUID().toString()
    return endPushToTalk(captureId)
  }

  internal suspend fun endPushToTalk(captureId: String): TalkPttStopPayload =
    try {
      withContext(Dispatchers.Main) {
        awaitPushToTalkRelease(captureId)
        val cleared =
          clearPushToTalkRecognition(captureId)
            ?: return@withContext TalkPttStopPayload(captureId = captureId, transcript = null, status = "idle")
        val transcript = cleared.transcript

        if (transcript.isEmpty()) {
          return@withContext finishClearedPushToTalk(captureId, cleared, status = "empty")
        }

        if (!isConnected()) {
          return@withContext finishClearedPushToTalk(
            captureId,
            cleared,
            status = "offline",
            transcript = transcript,
            statusText = nativeText("Gateway not connected"),
          )
        }

        setStatus(nativeText("Thinking…"), awaitingAgent = true)
        lateinit var finishingJob: Job
        finishingJob =
          // Gateway-scoped so a switch drops the stale finalize; the NonCancellable
          // finally still resumes capture when the scope cancels this job.
          gatewayWorkScope.launch(start = CoroutineStart.LAZY) {
            try {
              finalizeTranscript(transcript)
            } finally {
              withContext(NonCancellable + Dispatchers.Main) {
                resumeRealtimeCaptureAfterPushToTalk(captureId)
                clearFinishingPushToTalk(captureId, finishingJob)
              }
            }
          }
        // Cancellation can win before a lazy coroutine enters its body, in which
        // case its Main-confined finally block never runs. Clear only the exact
        // owner here, then resume its microphone on Main if the parent is live.
        finishingJob.invokeOnCompletion {
          if (clearFinishingPushToTalk(captureId, finishingJob)) {
            scope.launch(Dispatchers.Main.immediate) {
              resumeRealtimeCaptureAfterPushToTalk(captureId)
            }
          }
        }
        // Publish the job before it can run so stop() cannot clear ownership while
        // an untracked finalizer still uses shared chat and playback state.
        synchronized(finishingPttLock) {
          finishingPttCaptureId = captureId
          finishingPttJob = finishingJob
          finishingJob.start()
        }
        finishPushToTalk(
          TalkPttStopPayload(captureId = captureId, transcript = transcript, status = "queued"),
          cleared.completion,
        )
      }
    } catch (err: CancellationException) {
      // Mirror the normal termination tail: resume realtime capture, restore status, and
      // resolve the PTT completion so a cancelled end (gateway drop) cannot leave Talk
      // paused or an awaiter stuck behind the release wait.
      withContext(NonCancellable + Dispatchers.Main) {
        val cleared = clearPushToTalkRecognition(captureId)
        if (cleared != null) {
          finishClearedPushToTalk(
            captureId,
            cleared,
            status = "cancelled",
            transcript = cleared.transcript.ifEmpty { null },
          )
        }
      }
      throw err
    }

  /** Cancels push-to-talk capture without sending the current transcript. */
  suspend fun cancelPushToTalk(): TalkPttStopPayload {
    val captureId = activePttCaptureId ?: UUID.randomUUID().toString()
    return cancelPushToTalk(captureId)
  }

  internal suspend fun cancelPushToTalk(captureId: String): TalkPttStopPayload =
    withContext(Dispatchers.Main) {
      val cleared =
        clearPushToTalkRecognition(captureId)
          ?: return@withContext TalkPttStopPayload(captureId = captureId, transcript = null, status = "idle")
      finishClearedPushToTalk(captureId, cleared, status = "cancelled")
    }

  /** Starts a bounded one-shot PTT turn that auto-stops on silence or timeout. */
  internal suspend fun beginPushToTalkOnce(
    maxDurationMs: Long = 12_000L,
    canStartCapture: () -> Boolean = { true },
  ): TalkPttOnceStart {
    val busyCaptureId = activePttCaptureId ?: finishingPttCaptureId
    if (busyCaptureId != null) {
      return TalkPttOnceStart.Busy(
        TalkPttStopPayload(
          captureId = busyCaptureId,
          transcript = null,
          status = "busy",
        ),
      )
    }

    val completion = CompletableDeferred<TalkPttStopPayload>()
    val start =
      startPushToTalk(
        allowNewCapture = true,
        canStartCapture = canStartCapture,
        completion = completion,
        autoStopAfterMs = maxDurationMs,
      )
    return if (start.started) {
      TalkPttOnceStart.Started(captureId = start.captureId, completion = completion)
    } else {
      TalkPttOnceStart.Busy(TalkPttStopPayload(captureId = start.captureId, transcript = null, status = "busy"))
    }
  }

  /** Waits for a started one-shot turn without keeping NodeRuntime preparation locked. */
  internal suspend fun awaitPushToTalkOnce(start: TalkPttOnceStart): TalkPttStopPayload =
    when (start) {
      is TalkPttOnceStart.Busy -> {
        start.payload
      }

      is TalkPttOnceStart.Started -> {
        try {
          start.completion.await()
        } catch (err: Throwable) {
          withContext(NonCancellable) {
            cancelPushToTalk(start.captureId)
          }
          throw err
        }
      }
    }

  /** When true, play TTS for all final chat responses (even ones we didn't initiate). */
  @Volatile var ttsOnAllResponses = false

  fun playTtsForText(text: String) {
    val playbackToken = cancelActivePlayback()
    invalidateConfig()
    gatewayWorkScope.launch {
      playAssistant(text, playbackToken)
    }
  }

  fun handleGatewayEvent(
    event: String,
    payloadJson: String?,
  ) {
    when (event) {
      "config.changed" -> return invalidateConfig()
      "talk.event" -> return handleRealtimeTalkEvent(payloadJson)
      "talk.voice.change" -> return handleRealtimeVoiceChange(payloadJson)
    }
    if (event != "chat") return
    val obj = parseJsonParamsObject(payloadJson) ?: return
    val runId = obj["runId"].asJsonStringOrNull() ?: return
    val state = obj["state"].asJsonStringOrNull() ?: return

    val eventSession = obj["sessionKey"]?.asJsonStringOrNull()
    // Consults use the acknowledged agent target, which can differ from the
    // voice key. Ordinary chat keeps its session privacy filter below.
    if (
      realtimeAgentCoordinator.handleChatEvent(
        sessionKey = eventSession,
        runId = runId,
        state = state,
        message = obj["message"],
      )
    ) {
      return
    }

    handleNonRealtimeAgentChatEvent(
      sessionKey = eventSession,
      agentId = obj["agentId"].asJsonStringOrNull(),
      runId = runId,
      state = state,
      message = obj["message"],
    )
  }

  private fun handleNonRealtimeAgentChatEvent(
    sessionKey: String?,
    agentId: String? = null,
    runId: String,
    state: String,
    message: JsonElement?,
  ) {
    synchronized(realtimeCapturePauseLock) {
      val active = nativeSessionKey
      val selected = _isEnabled.value && enabledSessionKey != null && finishingPttCaptureId == null
      val resolved = resolvedCallKey.takeIf { selected }
      val owner = active.takeIf { it.startsWith("agent:") }?.substringAfter(':')?.substringBefore(':')
      if (owner != null && agentId != null && owner != agentId) return
      if (resolved != null) {
        if (sessionKey != resolved || (resolved == "global" && runId != pendingRunId && agentId == null)) return
      } else if (selected && owner != null && (sessionKey != active || runId == pendingRunId)) {
        // Exact typed replies can play immediately; only our own final may bind a canonical alias.
        if (runId != pendingRunId || sessionKey.isNullOrBlank()) return
        if (sessionKey.startsWith("agent:") && !sessionKey.startsWith("agent:$owner:")) return
        if (state == "final") resolvedCallKey = sessionKey
      } else if (sessionKey != null && sessionKey != active) {
        return
      }
    }

    // If this is a response we initiated, handle normally below.
    // Otherwise, if ttsOnAllResponses, finish streaming TTS on terminal events.
    val pending = pendingRunId
    val knownRun = pending == runId || synchronized(completedRunsLock) { completedRunStates.containsKey(runId) }
    if (!knownRun) {
      // A live realtime relay owns speech, including gateway-run consult answers;
      // local TTS would repeat them on a media stream the mic's AEC does not cancel.
      if (ttsOnAllResponses && state == "final" && realtimeSessionId == null) {
        val text = ChatEventText.assistantTextFromMessage(message)
        if (!text.isNullOrBlank()) {
          playTtsForText(text)
        }
      }
      return
    }
    val terminal =
      when (state) {
        "final" -> true
        "aborted", "error" -> false
        else -> null
      } ?: return
    // Cache text from final event so we never need to poll chat.history
    if (terminal) {
      val text = ChatEventText.assistantTextFromMessage(message)
      if (!text.isNullOrBlank()) {
        completedRunTexts.cacheRunValue(runId, text)
      }
    }
    completedRunStates.cacheRunValue(runId, terminal)

    if (runId != pendingRunId) return
    pendingFinal?.complete(terminal)
    pendingFinal = null
    pendingRunId = null
  }

  internal suspend fun runE2eRealtimeTurn(
    userText: String,
    assistantText: String,
    timeoutMs: Long,
  ) {
    if (!_isEnabled.value) {
      setEnabled(true)
    }
    val sessionId = awaitRealtimeSessionId(timeoutMs)
    handleGatewayEvent("talk.event", realtimeTranscriptPayload(sessionId = sessionId, role = "user", text = userText))
    handleGatewayEvent("talk.event", realtimeTranscriptPayload(sessionId = sessionId, role = "assistant", text = assistantText))
  }

  /** Enables or disables local assistant audio playback and stops active audio when disabled. */
  fun setPlaybackEnabled(enabled: Boolean) {
    synchronized(playbackLock) {
      if (playbackEnabled == enabled) return
      playbackEnabled = enabled
    }
    if (!enabled) {
      synchronized(realtimeCapturePauseLock) { chimeJob?.cancel() }
      stopRealtimePlayback()
      cancelActivePlayback()
    }
  }

  suspend fun refreshConfig() {
    invalidateConfig()
    ensureConfigLoaded()
  }

  internal suspend fun resolveRealtimeLanguageHint(requestedLanguage: String?): String? {
    ensureConfigLoaded()
    return resolveRealtimeTranscriptionLanguageHint(
      configuredLocaleTag = speechLocale,
      requestedLanguage = requestedLanguage,
      deviceLocaleTag = Locale.getDefault().toLanguageTag(),
    )
  }

  suspend fun speakAssistantReply(text: String) {
    if (!playbackEnabled) return
    val playbackToken = cancelActivePlayback()
    playAssistant(text, playbackToken)
  }

  private fun start() {
    if (realtimeSessionId != null || realtimeCaptureJob?.isActive == true) return
    if (scope.coroutineContext[Job]?.isActive == false) return
    val notifyStopped = captureRelayStopNotification()
    val generation =
      synchronized(realtimeCapturePauseLock) {
        relayStopNotification = notifyStopped
        stopRequested = false
        listeningMode = true
        startGeneration.incrementAndGet()
      }
    Log.d(tag, "start")
    gatewayWorkScope.launch {
      try {
        audioRetirement.await()
        ensureConfigLoaded()
        if (generation != startGeneration.get() || !_isEnabled.value || stopRequested) return@launch
        val route = configCache.get().value.route
        if (route == TalkModeRoute.RealtimeRelay) {
          startRealtimeRelay(generation)
        } else {
          startNativeTalk(generation, route)
        }
      } catch (err: Throwable) {
        if (err is CancellationException) return@launch
        Log.w(tag, "start failed: ${err.message ?: err::class.simpleName}")
        disableRealtimeModeAndNotifyOwner(generation, nativeText("Start failed: \$message", err.message ?: err::class.simpleName.orEmpty()))
      }
    }
  }

  private fun stop(
    disposition: TalkSessionCloseDisposition,
    userEndedTalk: Boolean,
  ) {
    val cancelled =
      synchronized(realtimeCapturePauseLock) {
        val playEndChime = finishChimesLocked(userEndedTalk)
        stopRequested = true
        listeningMode = false
        activePttCaptureId = null
        startGeneration.incrementAndGet()
        val jobs =
          listOfNotNull(
            synchronized(finishingPttLock) { finishingPttJob },
            pttCompletion,
            pttReleaseCompletion,
            pttTimeoutJob,
            restartJob,
            silenceJob,
            pendingFinal,
          )
        pttAutoStopEnabled = false
        pttCompletion = null
        pttReleaseCompletion = null
        pttTimeoutJob = null
        restartJob = null
        silenceJob = null
        closePushToTalkRung()
        clearRecognizedTranscript()
        _isListening.value = false
        setStatus(nativeText("Off"), state = TalkStatusState.Off)
        stopRealtimeRelay(disposition = disposition)
        pendingRunId = null
        pendingFinal = null
        synchronized(completedRunsLock) {
          completedRunStates.clear()
          completedRunTexts.clear()
        }
        retireRecognizer()
        playEndChime?.invoke()
        jobs
      }
    // Completion handlers and SystemSpeech's beforeSpeak callback can reenter capture ownership.
    cancelled.forEach { it.cancel() }
    cancelActivePlayback()
    systemSpeech.shutdown()
  }

  /** A retired native recognizer can't transcribe the cue. Realtime gates PCM instead. */
  private fun listeningChimeLocked(realtime: Boolean) {
    val cue =
      when {
        !callReachedListening -> TalkChime.Listening
        nativeReplyFinished && !realtime -> TalkChime.ReadyForReply
        else -> null
      }
    callReachedListening = true
    nativeReplyFinished = false
    if (cue == null || !playbackEnabled || !isChimeEnabled(cue)) return
    if (!realtime) {
      _isListening.value = false
      retireRecognizer()
    }
    playChimeLocked(cue, realtime)
  }

  // Capture the existing route before teardown; play after capture and playout retire.
  private fun finishChimesLocked(normalEnd: Boolean = false): (() -> Unit)? {
    val playEnd =
      normalEnd && callReachedListening && playbackEnabled && isChimeEnabled(TalkChime.CallEnd) &&
        activePttCaptureId == null && realtimeCapturePause == null && currentStatus.state != TalkStatusState.TalkFailure
    callReachedListening = false
    nativeReplyFinished = false
    retireChimeLocked()
    if (!playEnd) return null
    val realtime = realtimeSessionId != null
    val audio = if (realtime) realtimeAudioInput?.retainCommunicationForChime() ?: return null else null
    return { playChimeLocked(TalkChime.CallEnd, realtime, audio) }
  }

  private fun retireChimeLocked() {
    val retired = chimeJob ?: return
    chimeJob = null
    microphoneGeneration.incrementAndGet()
    audioRetirement.retire(capture = retired)
  }

  private fun playChimeLocked(
    cue: TalkChime,
    realtime: Boolean,
    endingAudio: AndroidAudioInputSession.EndingChimeAudio? = null,
  ) {
    val generation = startGeneration.get()
    val retirement = audioRetirement.completion.value
    val job =
      gatewayWorkScope.launch(start = CoroutineStart.LAZY) {
        try {
          audioRetirement.await(retirement)
          if (endingAudio == null || endingAudio.eligible) playChime(cue, realtime)
        } catch (error: CancellationException) {
          throw error
        } catch (error: Exception) {
          Log.w(tag, "Status chime unavailable", error)
        }
      }
    chimeJob = job
    microphoneGeneration.incrementAndGet()
    job.invokeOnCompletion {
      endingAudio?.close()
      synchronized(realtimeCapturePauseLock) {
        if (chimeJob !== job) return@synchronized
        chimeJob = null
        microphoneGeneration.incrementAndGet()
        if (!realtime && cue != TalkChime.CallEnd && startGeneration.get() == generation &&
          _isEnabled.value && listeningMode && !_isMicrophoneMuted.value && realtimeCapturePause == null
        ) {
          start()
        }
      }
    }
    job.start()
  }

  private fun retireRecognizer() =
    synchronized(realtimeCapturePauseLock) {
      nativeMuteCompletion?.cancel()
      nativeMuteCompletion = null
      val retired = recognizer ?: return@synchronized
      recognizer = null
      val completion = CompletableDeferred<Unit>()
      audioRetirement.retire(cleanup = completion)
      val cleanup =
        Runnable {
          try {
            retired.cancel()
            retired.destroy()
            completion.complete(Unit)
          } catch (error: Exception) {
            completion.completeExceptionally(error)
          }
        }
      if (Looper.myLooper() == mainHandler.looper) {
        cleanup.run()
      } else if (!mainHandler.post(cleanup)) {
        completion.completeExceptionally(IllegalStateException("Speech recognizer cleanup unavailable"))
      }
    }

  private suspend fun awaitRealtimeSessionId(timeoutMs: Long): String =
    withTimeout(timeoutMs) {
      while (true) {
        realtimeSessionId?.let { return@withTimeout it }
        val status = currentStatus
        if (!_isEnabled.value && status.state != TalkStatusState.Off) {
          throw IllegalStateException(status.text.resolveNativeText())
        }
        delay(100L)
      }
      error("unreachable")
    }

  private suspend fun startRealtimeRelay(
    generation: Long,
    change: RealtimeVoiceChange? = null,
  ) {
    if (!isConnected()) {
      Log.w(tag, "realtime start: gateway not connected")
      disableRealtimeModeAndNotifyOwner(generation, nativeText("Gateway not connected"))
      return
    }

    if (!context.hasPermission(Manifest.permission.RECORD_AUDIO)) {
      Log.w(tag, "realtime start: microphone permission required")
      disableRealtimeModeAndNotifyOwner(generation, nativeText("Microphone permission required"))
      return
    }

    ensureConfigLoaded()
    cancelActivePlayback()
    synchronized(realtimeCapturePauseLock) {
      if (generation != startGeneration.get() || stopRequested) throw CancellationException("realtime talk stopped while connecting")
      if (activePttCaptureId == null) retireRecognizer()
    }
    audioRetirement.await()

    synchronized(realtimeCapturePauseLock) {
      if (generation != startGeneration.get() || !_isEnabled.value || stopRequested) throw CancellationException("realtime talk stopped while connecting")
      setStatus(TalkStatus(nativeText("Connecting…"), TalkStatusState.Active, awaitingAgent = true, route = TalkModeRoute.RealtimeRelay, connecting = true))
    }
    val language = realtimeTranscriptionLanguage(resolvedSpeechLocaleTag())
    val lease = change?.lease ?: session.captureRequestLease(gatewayStableId()) ?: error("Gateway not connected")
    val supportsVoiceSelection = listOf("talk.voice.get", "talk.voice.set", "talk.voice.complete").all(lease::supportsMethod)
    val transportGeneration = change?.gatewayGeneration ?: gatewayGeneration.get()
    val pinned = callSessionKey
    // Relay creation can qualify a bare key even when sessions.resolve confirmed its owner.
    if (change == null) {
      val selected = selectedChatKey
      if (selected != null && resolveChatKey(lease, pinned, selected) == selected) {
        disableRealtimeModeAndNotifyOwner(generation, nativeText("Select an agent conversation to start Talk."))
        return
      }
    }
    val sessionKey = change?.sessionKey ?: pinned
    val create: suspend (String?) -> String = { requestedLanguage ->
      val params =
        buildJsonObject {
          put("sessionKey", JsonPrimitive(sessionKey))
          put("mode", JsonPrimitive("realtime"))
          put("transport", JsonPrimitive("gateway-relay"))
          put("brain", JsonPrimitive("agent-consult"))
          if (supportsVoiceSelection) put("capabilities", JsonArray(listOf(JsonPrimitive("voice-selection"))))
          if (change != null) {
            put("voiceChangeId", JsonPrimitive(change.id))
            put("voice", JsonPrimitive(change.voice))
          }
          requestedLanguage?.let { put("language", JsonPrimitive(it)) }
        }
      lease.request("talk.session.create", params.toString(), timeoutMs = 15_000) { enqueue ->
        synchronized(realtimeCapturePauseLock) {
          if (generation != startGeneration.get() || transportGeneration != gatewayGeneration.get() || !_isEnabled.value || stopRequested) {
            throw CancellationException("realtime talk stopped while connecting")
          }
          if (change != null) assertVoiceChangeCurrent(change)
          enqueue()
        }
      }
    }
    // A replacement is a single claimed operation; never retry it as a fresh call.
    val payload = if (change == null) requestPhoneRealtimeSessionWithLanguageFallback(language, create) else create(language)
    val root = json.parseToJsonElement(payload).asObjectOrNull()
    val relaySession = root?.get("relaySessionId").asJsonStringOrNull()
    val sessionId = relaySession ?: root?.get("sessionId").asJsonStringOrNull()
    if (sessionId.isNullOrBlank()) {
      throw IllegalStateException("talk.session.create returned no session id")
    }
    val admitted =
      synchronized(realtimeCapturePauseLock) {
        if (generation != startGeneration.get() || transportGeneration != gatewayGeneration.get() || !lease.isCurrent() || !_isEnabled.value || stopRequested || (change != null && realtimeVoiceChange !== change)) {
          return@synchronized false
        }
        // Session publication and capture installation are one transition. PTT
        // therefore either blocks startup or detaches every installed capture job.
        realtimeAgentCoordinator.beginSession(
          RealtimeAgentSession(
            relaySessionId = sessionId,
            sessionKey = sessionKey,
          ),
        )
        realtimeSessionId = sessionId
        realtimeSessionKey = sessionKey
        realtimeRequestLease = lease
        if (change != null) change.replacementSessionId = sessionId
        realtimePlayoutSession = createRealtimePlayoutSession(sessionId, lease)
        val pause = realtimeCapturePause
        if (pause != null) {
          realtimeCapturePause = pause.copy(sessionId = sessionId)
          realtimeOutputSuppressed = true
        } else {
          realtimeOutputSuppressed = false
          _isListening.value = !_isMicrophoneMuted.value
          if (change == null) setStatus(nativeText("Listening"))
          startRealtimeCaptureLocked(sessionId)
        }
        true
      }
    if (!admitted) {
      // Stop never owned this session; the creator must close it even if its job was cancelled.
      withContext(NonCancellable) {
        runCatching { lease.closeTalkSession(sessionId, TalkSessionCloseDisposition.Detach) }
      }
      throw CancellationException("realtime talk stopped while connecting")
    }
    Log.d(tag, "realtime session ready relaySessionId=$sessionId")
  }

  private fun assertVoiceChangeCurrent(change: RealtimeVoiceChange) {
    check(
      realtimeVoiceChange === change && change.generation == startGeneration.get() &&
        change.gatewayGeneration == gatewayGeneration.get() && change.lease.isCurrent() &&
        _isEnabled.value && !stopRequested,
    ) { "Voice change is no longer active" }
  }

  private fun handleRealtimeVoiceChange(payloadJson: String?) {
    val event = parseJsonParamsObject(payloadJson) ?: return
    val id = event["changeId"].asJsonStringOrNull()?.takeIf(String::isNotBlank) ?: return
    val originalId = event["voiceSessionId"].asJsonStringOrNull()?.takeIf(String::isNotBlank) ?: return
    val sessionKey = event["sessionKey"].asJsonStringOrNull()?.takeIf(String::isNotBlank) ?: return
    val voice = event["voice"].asJsonStringOrNull()?.takeIf(String::isNotBlank) ?: return
    var stopped: (() -> Unit)? = null
    val change =
      synchronized(realtimeCapturePauseLock) {
        if (event["phase"].asJsonStringOrNull() == "cancelled") {
          val pending = realtimeVoiceChange
          if (pending?.id == id && pending.originalSessionId == originalId && pending.sessionKey == sessionKey) {
            realtimeVoiceChange = null
            setTalkFailure(nativeText("Talk failed: Voice change was cancelled. Start Talk again."))
            stopRealtimeRelay(preserveStatus = true)
            stopped = disableRealtimeModeLocked()
          }
          return@synchronized null
        }
        if (event["phase"].asJsonStringOrNull() != "requested" || realtimeVoiceChange != null ||
          realtimeSessionId != originalId || realtimeSessionKey != sessionKey ||
          !_isEnabled.value || stopRequested || !realtimeRelayModelSupported
        ) {
          return@synchronized null
        }
        val lease = realtimeRequestLease?.takeIf { it.isCurrent() } ?: return@synchronized null
        RealtimeVoiceChange(id, originalId, sessionKey, voice, lease, startGeneration.get(), gatewayGeneration.get()).also {
          realtimeVoiceChange = it
        }
      }
    stopped?.invoke()
    if (change == null) return
    gatewayWorkScope.launch {
      var sourceCloseQueued = false

      suspend fun closeSource() {
        change.lease.closeTalkSession(change.originalSessionId, TalkSessionCloseDisposition.Detach) { enqueue ->
          enqueue()
          sourceCloseQueued = true
        }
      }
      try {
        withTimeout(70_000) {
          synchronized(realtimeCapturePauseLock) {
            assertVoiceChangeCurrent(change)
            stopRealtimeRelay(closeSession = false, preserveVoiceChange = true)
            setStatus(nativeText("Connecting…"), awaitingAgent = true)
          }
          // Closing the source first lets the Gateway seed the replacement from its final history.
          // The pending voice-change owner preserves accepted work; output cancellation would abort it.
          closeSource()
          audioRetirement.await()
          synchronized(realtimeCapturePauseLock) { assertVoiceChangeCurrent(change) }
          startRealtimeRelay(change.generation, change)
          completeRealtimeVoiceChange(change)
          synchronized(realtimeCapturePauseLock) {
            assertVoiceChangeCurrent(change)
            realtimeVoiceChange = null
            if (!isRealtimeCapturePaused()) setStatus(nativeText("Listening"))
          }
        }
      } catch (error: Throwable) {
        // Preserve the pending handoff while closing a source whose request never reached the socket.
        if (!sourceCloseQueued) withContext(NonCancellable) { runCatching { closeSource() } }
        val notify =
          synchronized(realtimeCapturePauseLock) {
            if (realtimeVoiceChange !== change) return@synchronized null
            setTalkFailure(nativeText("Talk failed: Could not change voice. Start Talk again."))
            stopRealtimeRelay(preserveStatus = true)
            disableRealtimeModeLocked()
          }
        notify?.invoke()
        if (error is CancellationException) throw error
        Log.w(tag, "realtime voice change failed: ${error.message}")
      }
    }
  }

  private suspend fun completeRealtimeVoiceChange(change: RealtimeVoiceChange) {
    while (true) {
      val ready =
        synchronized(realtimeCapturePauseLock) {
          assertVoiceChangeCurrent(change)
          if (realtimeCapturePause != null) null else checkNotNull(realtimeCaptureReady) { "Replacement microphone is unavailable" }
        }
      try {
        ready?.await()
      } catch (error: Throwable) {
        currentCoroutineContext().ensureActive()
        synchronized(realtimeCapturePauseLock) {
          assertVoiceChangeCurrent(change)
          if (realtimeCaptureReady === ready && realtimeCapturePause == null) throw error
        }
        continue
      }
      val params =
        buildJsonObject {
          put("changeId", JsonPrimitive(change.id))
          put("voiceSessionId", JsonPrimitive(checkNotNull(change.replacementSessionId)))
          put("outcome", JsonPrimitive("ready"))
        }
      try {
        val response =
          change.lease.request("talk.voice.complete", params.toString(), timeoutMs = 70_000) { enqueue ->
            synchronized(realtimeCapturePauseLock) {
              assertVoiceChangeCurrent(change)
              val currentReady = realtimeCaptureReady
              // PTT may replace the recorder while this request waits for the socket.
              if (realtimeCapturePause == null && (currentReady == null || !currentReady.isCompleted || currentReady.isCancelled || realtimeAudioInput == null)) {
                throw RealtimeCaptureChanged()
              }
              enqueue()
            }
          }
        check(parseJsonBooleanFlag(json.parseToJsonElement(response).asObjectOrNull(), "ok") == true) {
          "Voice change was not confirmed"
        }
        return
      } catch (_: RealtimeCaptureChanged) {
        currentCoroutineContext().ensureActive()
      }
    }
  }

  private fun cancelRealtimeVoiceChange() {
    val change = realtimeVoiceChange ?: return
    realtimeVoiceChange = null
    gatewayWorkScope.launch {
      runCatching {
        val params =
          buildJsonObject {
            put("changeId", JsonPrimitive(change.id))
            change.replacementSessionId?.let { put("voiceSessionId", JsonPrimitive(it)) }
            put("outcome", JsonPrimitive("failed"))
            put("error", JsonPrimitive("Android voice call stopped before the voice change completed"))
          }
        change.lease.request("talk.voice.complete", params.toString(), timeoutMs = 5_000)
      }
    }
  }

  private suspend fun startNativeTalk(
    generation: Long,
    route: TalkModeRoute,
  ) {
    if (!isConnected()) {
      disableRealtimeModeAndNotifyOwner(generation, nativeText("Gateway not connected"))
      return
    }
    if (!context.hasPermission(Manifest.permission.RECORD_AUDIO)) {
      disableRealtimeModeAndNotifyOwner(generation, nativeText("Microphone permission required"))
      return
    }
    if (!SpeechRecognizer.isRecognitionAvailable(context)) {
      disableRealtimeModeAndNotifyOwner(generation, nativeText("Speech recognizer unavailable"))
      return
    }
    // A missing row is a completed lookup too. The call's own final can still supply its canonical key.
    val lookupKey = enabledSessionKey?.takeIf { !nativeCallKeyChecked && it.startsWith("agent:") }
    val resolved =
      lookupKey?.let { key ->
        val lease = session.captureRequestLease(gatewayStableId()) ?: error("Gateway not connected")
        resolveChatKey(lease, key, selectedChatKey ?: key)
      }
    synchronized(realtimeCapturePauseLock) {
      if (generation != startGeneration.get() || !_isEnabled.value || stopRequested) return
      if (lookupKey != null) {
        resolvedCallKey = resolved
        nativeCallKeyChecked = true
      }
      retireRecognizer()
    }
    audioRetirement.await()
    withContext(Dispatchers.Main) {
      synchronized(realtimeCapturePauseLock) {
        if (generation != startGeneration.get() || !_isEnabled.value || stopRequested) return@withContext
        if (_isMicrophoneMuted.value) {
          setStatus(nativeText("Listening"), route = route)
          return@withContext
        }
        recognizer = SpeechRecognizer.createSpeechRecognizer(context).also { it.setRecognitionListener(recognitionListener(null, it)) }
        // Record the admitted route, not a later config refresh, for this native speech loop.
        setStatus(nativeText("Listening"), route = route)
        startListeningInternal(markListening = true)
        startSilenceMonitor()
      }
    }
  }

  private fun disableRealtimeModeAndNotifyOwner(
    generation: Long,
    status: NativeText,
  ) {
    val stopped =
      synchronized(realtimeCapturePauseLock) {
        if (generation != startGeneration.get()) return
        setTalkFailure(status)
        stopRealtimeRelay(closeSession = false, preserveStatus = true)
        disableRealtimeModeLocked()
      }
    stopped?.invoke()
  }

  /** Returned claim is checked by the outer capture owner under its own lock. */
  private fun disableRealtimeModeLocked(): (() -> Unit)? {
    if (!_isEnabled.value) return null
    finishChimesLocked()
    _isEnabled.value = false
    _isListening.value = false
    val generation = startGeneration.get()
    val notify = relayStopNotification
    return { notify { synchronized(realtimeCapturePauseLock) { startGeneration.get() == generation && !_isEnabled.value } } }
  }

  private fun failRealtimeRelay(
    sessionId: String,
    message: String,
    owner: RealtimePlayout.Session? = null,
    inputGeneration: Long? = null,
  ) {
    val stopped =
      synchronized(realtimeCapturePauseLock) {
        if (realtimeSessionId != sessionId ||
          (owner != null && realtimePlayoutSession !== owner) ||
          (inputGeneration != null && audioInputGeneration.get() != inputGeneration)
        ) {
          return
        }
        setTalkFailure(nativeText("Talk failed: \$message", message))
        stopRealtimeRelay(preserveStatus = true)
        disableRealtimeModeLocked()
      }
    stopped?.invoke()
  }

  private fun realtimeCloseStatus(reason: String?): TalkStatus =
    when (reason) {
      null, "completed" -> {
        TalkStatus(text = nativeText("Off"), state = TalkStatusState.Off)
      }

      "error" -> {
        TalkStatus(
          text = nativeText("Talk failed: Realtime provider closed unexpectedly."),
          state = TalkStatusState.TalkFailure,
        )
      }

      else -> {
        TalkStatus(
          text = nativeText("Talk failed: Realtime provider closed: \$reason", reason),
          state = TalkStatusState.TalkFailure,
        )
      }
    }

  private data class RealtimeCapturedFrame(
    val bytes: ByteArray,
    val microphoneGeneration: Long,
  )

  /** Caller holds [realtimeCapturePauseLock] so PTT cannot miss newly installed jobs. */
  @SuppressLint("MissingPermission")
  private fun startRealtimeCaptureLocked(sessionId: String) {
    val ready = CompletableDeferred<Unit>()
    realtimeCaptureReady = ready
    val lease = realtimeRequestLease
    audioRetirement.retire(realtimeCaptureJob, realtimeAudioInput)
    realtimeAudioInput = null
    realtimeAppendJob?.cancel()
    val inputGeneration = audioInputGeneration.incrementAndGet()
    onAppliedAudioInputChanged(null)
    val audioFrames =
      Channel<RealtimeCapturedFrame>(
        capacity = 4,
        onBufferOverflow = BufferOverflow.DROP_OLDEST,
      )
    realtimeAppendJob =
      gatewayWorkScope.launch(realtimeCaptureDispatcher) {
        for (frame in audioFrames) {
          if (realtimeSessionId != sessionId || audioInputGeneration.get() != inputGeneration || microphoneGeneration.get() != frame.microphoneGeneration) continue
          if (!shouldAppendRealtimeCapturedFrame(frame.bytes.size)) continue
          val audioBase64 = Base64.encodeToString(frame.bytes, Base64.NO_WRAP)
          val params =
            buildJsonObject {
              put("sessionId", JsonPrimitive(sessionId))
              put("audioBase64", JsonPrimitive(audioBase64))
              put("timestamp", JsonPrimitive(SystemClock.elapsedRealtime()))
            }
          try {
            session.sendRequestFrameForEndpoint(
              lease?.endpointStableId,
              "talk.session.appendAudio",
              params.toString(),
              timeoutMs = 8_000,
              withEnqueue = { enqueue ->
                // Cancellation can claim capture while this frame waits for the socket.
                synchronized(realtimeCapturePauseLock) {
                  if (realtimeSessionId != sessionId || audioInputGeneration.get() != inputGeneration || microphoneGeneration.get() != frame.microphoneGeneration || !shouldAppendRealtimeCapturedFrame(frame.bytes.size)) {
                    throw CancellationException("realtime audio frame superseded")
                  }
                  check(lease?.isCurrent() == true) { "realtime audio connection changed" }
                  enqueue()
                }
              },
            ) { error ->
              Log.w(tag, "realtime appendAudio failed: ${error.message}")
              failRealtimeRelay(sessionId, error.message, inputGeneration = inputGeneration)
            }
          } catch (_: CancellationException) {
            // A rejected frame does not end capture; actual job cancellation does.
            currentCoroutineContext().ensureActive()
          } catch (err: Throwable) {
            Log.w(tag, "realtime appendAudio failed: ${err.message ?: err::class.simpleName}")
            failRealtimeRelay(sessionId, err.message ?: err::class.simpleName ?: "request failed", inputGeneration = inputGeneration)
          }
        }
      }
    realtimeCaptureJob =
      gatewayWorkScope.launch(realtimeCaptureDispatcher) {
        var audioInput: AndroidAudioInputSession? = null
        val captureJob = coroutineContext[Job]
        val isCurrent = { captureJob?.isActive == true && audioInputGeneration.get() == inputGeneration && realtimeSessionId == sessionId }
        try {
          audioRetirement.await()
          val frameBytes = realtimeSampleRateHz * 2 * realtimeAudioFrameMs / 1000
          val openedAudioInput =
            AndroidAudioInputSession.open(
              context,
              realtimeSampleRateHz,
              frameBytes,
              preferredAudioInputDevice(),
              { key ->
                if (isCurrent()) onAppliedAudioInputChanged(key)
              },
              communication = true,
              isCurrent = isCurrent,
              onFocusLost = { failRealtimeRelay(sessionId, "audio focus lost", inputGeneration = inputGeneration) },
            )
          audioInput = openedAudioInput
          synchronized(realtimeCapturePauseLock) {
            if (!isCurrent()) return@launch
            realtimeAudioInput = openedAudioInput
          }
          val buffer = ByteArray(frameBytes)
          audioInput.startRecording()
          ready.complete(Unit)
          while (isCurrent() && _isEnabled.value) {
            val frameGeneration = microphoneGeneration.get()
            val read = audioInput.read(buffer)
            synchronized(realtimeCapturePauseLock) {
              if (read > 0 && isCurrent() && _isEnabled.value && !callReachedListening && _isListening.value &&
                realtimeCapturePause == null && realtimeVoiceChange == null && currentStatus.state == TalkStatusState.Active
              ) {
                listeningChimeLocked(realtime = true)
              }
              if (read > 0 && microphoneGeneration.get() == frameGeneration && shouldAppendRealtimeCapturedFrame(read)) {
                // Silence keeps provider VAD/end-of-speech working without sending
                // any microphone sound. Retain communication routing/AEC for replies.
                val bytes = if (_isMicrophoneMuted.value) ByteArray(read) else buffer.copyOf(read)
                audioFrames.trySend(RealtimeCapturedFrame(bytes, frameGeneration))
              }
            }
          }
        } catch (err: Throwable) {
          if (err is CancellationException) throw err
          ready.completeExceptionally(err)
          Log.w(tag, "realtime capture failed: ${err.message ?: err::class.simpleName}")
          failRealtimeRelay(sessionId, err.message ?: err::class.simpleName ?: "capture failed", inputGeneration = inputGeneration)
        } finally {
          audioFrames.close()
          synchronized(realtimeCapturePauseLock) {
            if (realtimeAudioInput === audioInput) realtimeAudioInput = null
          }
          audioInput?.close()
        }
      }
    realtimeCaptureJob?.invokeOnCompletion {
      // A PTT pause can retire the recorder before it starts; its owner intentionally owns input.
      if (it is CancellationException) {
        ready.complete(Unit)
      } else if (!ready.isCompleted) {
        ready.completeExceptionally(it ?: IllegalStateException("Microphone closed before readiness"))
      }
    }
  }

  private fun shouldAppendRealtimeCapturedFrame(length: Int): Boolean =
    length > 0 &&
      chimeJob == null &&
      pendingRealtimeOutputClear == null &&
      realtimeCapturePause == null &&
      !localMediaPlaybackActive &&
      // A navigation prompt or notification sound must not reach the provider as user speech.
      realtimeAudioInput?.focusInterrupted != true &&
      (_isMicrophoneMuted.value || !realtimePlayoutDelegate.isInitialized() || !realtimePlayout.isPlaying || realtimeAudioInput?.canCaptureDuringPlayback == true)

  // Playback retains the response that admitted it, even after newer work starts.
  private fun realtimeOutputStatusOwner(turnId: String?): TalkStatusOwner {
    val output = realtimeOutputTurn
    // Consult work has no provider response yet. Only subsequent output may adopt it;
    // a terminal event or a previously queued playback callback cannot finish it.
    val awaitingOutput = currentStatus.awaitingAgent && currentStatus.owner.responseTurnId == null
    if (!turnId.isNullOrBlank() && output?.id == turnId && !awaitingOutput) return output.statusOwner
    return currentStatus.owner.also { realtimeOutputTurn = RealtimeOutputTurn(turnId, it) }
  }

  private fun handleRealtimeTalkEvent(payloadJson: String?) {
    val obj = parseJsonParamsObject(payloadJson) ?: return
    val sessionId = obj["relaySessionId"].asJsonStringOrNull() ?: obj["sessionId"].asJsonStringOrNull()
    var stopped: (() -> Unit)? = null
    var afterDispatch: (() -> Unit)? = null
    synchronized(realtimeCapturePauseLock) {
      val currentSessionId = realtimeSessionId
      if (currentSessionId == null || sessionId != currentSessionId) return
      val owner = realtimePlayoutSession
      val turnId = obj["talkEvent"].asObjectOrNull()?.get("turnId").asJsonStringOrNull()
      when (val type = obj["type"].asJsonStringOrNull()) {
        "ready" -> {
          if (realtimeVoiceChange != null) return
          if (isRealtimeCapturePaused()) return
          _isListening.value = !_isMicrophoneMuted.value
          setStatus(nativeText("Listening"))
        }

        "inputAudio" -> {
          if (realtimeCapturePause != null) return
          // Output remains suppressed through the cancelled pre-PTT turn. The
          // first accepted resumed frame establishes the next provider turn.
          realtimeOutputSuppressed = false
          _isListening.value = !_isMicrophoneMuted.value
        }

        "responseStarted" -> {
          val responseTurnId = obj["turnId"].asJsonStringOrNull()?.takeIf(String::isNotBlank) ?: return
          if (realtimeOutputSuppressed || realtimeOutputTurn?.id == responseTurnId) return
          setStatus(TalkStatus(nativeText("Thinking…"), TalkStatusState.Active, awaitingAgent = true, owner = TalkStatusOwner(responseTurnId)))
          realtimeOutputStatusOwner(responseTurnId)
        }

        "audio" -> {
          if (realtimeOutputSuppressed) return
          if (turnId.isNullOrBlank()) return
          val statusOwner = realtimeOutputStatusOwner(turnId)
          finishRealtimeConversationEntry(VoiceConversationRole.User)
          val audioBase64 = obj["audioBase64"].asJsonStringOrNull() ?: return
          val bytes =
            try {
              Base64.decode(audioBase64, Base64.DEFAULT)
            } catch (err: Throwable) {
              Log.w(tag, "realtime audio decode failed: ${err.message ?: err::class.simpleName}")
              return
            }
          if (playbackEnabled) afterDispatch = owner?.let { realtimePlayout.audio(it, bytes, statusOwner) }
        }

        "audioDone" -> {
          val output = realtimeOutputTurn?.takeIf { !turnId.isNullOrBlank() && it.id == turnId } ?: return
          // Empty responses settle too; queued PCM still owns its physical drain.
          afterDispatch = owner?.let { realtimePlayout.refreshState(it, output.statusOwner) }
        }

        "clear" -> {
          val cancelsTurn = obj["talkEvent"].asObjectOrNull()?.get("type").asJsonStringOrNull() == "turn.cancelled"
          val activeTurnId = realtimeOutputTurn?.id
          if (cancelsTurn && !turnId.isNullOrBlank() && activeTurnId != null && turnId != activeTurnId) return
          // Provider clears flush the sink; only turn.cancelled acknowledges cancellation.
          val pending = pendingRealtimeOutputClear.takeIf { cancelsTurn && !turnId.isNullOrBlank() }
          val cleared = stopRealtimePlayback(owner)
          afterDispatch = {
            cleared.invokeOnCompletion { error -> pending?.complete(if (error == null) turnId else null) }
          }
        }

        "mark" -> {
          val markName = obj["markName"].asJsonStringOrNull()?.trim()?.takeIf(String::isNotEmpty) ?: return
          afterDispatch = owner?.let { realtimePlayout.mark(it, markName) }
        }

        "transcript" -> {
          val role = obj["role"].asJsonStringOrNull()
          val isFinal = parseJsonBooleanFlag(obj, "final") == true
          val statusOwner = if (role == "assistant") realtimeOutputStatusOwner(turnId) else currentStatus.owner
          val text = obj["text"].asJsonStringOrNull()?.takeIf { if (isFinal) it.isNotBlank() else it.isNotEmpty() }
          if (text != null) {
            when (role) {
              "user" -> {
                upsertRealtimeConversation(VoiceConversationRole.User, text, isFinal)
              }

              "assistant" -> {
                upsertRealtimeConversation(VoiceConversationRole.Assistant, text, isFinal)
              }
            }
          }
          if (isFinal && role == "assistant") {
            // Final text can precede audio; refresh after queued playback without closing the turn.
            afterDispatch = owner?.let { realtimePlayout.refreshState(it, statusOwner) }
          }
        }

        "toolCall" -> {
          val callId = obj["callId"].asJsonStringOrNull() ?: return
          val name = obj["name"].asJsonStringOrNull() ?: return
          realtimeAgentCoordinator.handleToolCall(
            callId = callId,
            name = name,
            args = obj["args"],
            forced = parseJsonBooleanFlag(obj, "forced") == true,
          )
        }

        "toolResult" -> {
          Unit
        }

        "error" -> {
          val message = obj["message"].asJsonStringOrNull() ?: "realtime talk error"
          setTalkFailure(nativeText("Talk failed: \$message", message))
          Log.w(tag, "realtime error: $message")
        }

        "close" -> {
          val closeReason = obj["reason"].asJsonStringOrNull()?.trim()?.takeIf(String::isNotEmpty)
          val closeStatus =
            currentStatus.takeIf { it.state == TalkStatusState.TalkFailure } ?: realtimeCloseStatus(closeReason)
          Log.d(tag, "realtime close reason=$closeReason")
          val playEndChime = finishChimesLocked(_isEnabled.value && closeReason == "completed" && closeStatus.state == TalkStatusState.Off)
          stopRealtimeRelay(closeSession = false, preserveStatus = true)
          if (_isEnabled.value) {
            setStatus(closeStatus)
            stopped = disableRealtimeModeLocked()
          }
          playEndChime?.invoke()
        }

        else -> {
          if (type != null) Log.d(tag, "ignored realtime event type=$type")
        }
      }
    }
    afterDispatch?.invoke()
    stopped?.invoke()
  }

  private fun realtimeTranscriptPayload(
    sessionId: String,
    role: String,
    text: String,
  ): String =
    buildJsonObject {
      put("relaySessionId", JsonPrimitive(sessionId))
      put("type", JsonPrimitive("transcript"))
      put("role", JsonPrimitive(role))
      put("text", JsonPrimitive(text))
      put("final", JsonPrimitive(true))
    }.toString()

  private fun createRealtimePlayoutSession(
    sessionId: String,
    lease: GatewaySession.RequestLease,
  ): RealtimePlayout.Session {
    val generation = gatewayGeneration.get()
    val workScope = gatewayWorkScope
    lateinit var owner: RealtimePlayout.Session

    fun isCurrent() = realtimePlayoutSession === owner && realtimeSessionId == sessionId && gatewayGeneration.get() == generation
    owner =
      RealtimePlayout.Session(
        onState = { playing, statusOwner ->
          synchronized(realtimeCapturePauseLock) {
            if (isCurrent()) {
              setRealtimePlaying(playing)
              // Device completion is physical; it cannot finish a newer user request's status.
              status.update { current ->
                if (_isEnabled.value && current.owner === statusOwner) {
                  current.copy(text = if (playing) nativeText("Speaking…") else nativeText("Listening"), state = TalkStatusState.Active, awaitingAgent = false)
                } else {
                  current
                }
              }
            }
          }
        },
        onMark = { markName ->
          workScope.launch {
            try {
              if (isCurrent() && owner.active) {
                val params =
                  buildJsonObject {
                    put("sessionId", JsonPrimitive(sessionId))
                    put("markName", JsonPrimitive(markName))
                  }
                // The lease binds the physical socket; the enqueue check binds its live relay.
                lease.request("talk.session.acknowledgeMark", params.toString(), 8_000) { enqueue ->
                  synchronized(realtimeCapturePauseLock) {
                    if (!isCurrent() || !owner.active) throw CancellationException("realtime session replaced")
                    enqueue()
                  }
                }
              }
            } catch (error: Throwable) {
              if (error is CancellationException) throw error
              Log.d(tag, "realtime mark acknowledgement ignored: ${error.message ?: error::class.simpleName}")
            }
          }
        },
        onFailure = { message -> failRealtimeRelay(sessionId, message, owner) },
      )
    return owner
  }

  private fun stopRealtimePlayback(owner: RealtimePlayout.Session? = realtimePlayoutSession): Deferred<Unit> =
    synchronized(realtimeCapturePauseLock) {
      audioRetirement.retire(cleanup = owner?.takeIf { realtimePlayoutDelegate.isInitialized() }?.let { realtimePlayout.clear(it) })
    }

  private fun stopRealtimeRelay(
    closeSession: Boolean = true,
    preserveStatus: Boolean = false,
    preserveVoiceChange: Boolean = false,
    disposition: TalkSessionCloseDisposition = TalkSessionCloseDisposition.Detach,
  ) = synchronized(realtimeCapturePauseLock) {
    if (preserveVoiceChange) retireChimeLocked() else cancelRealtimeVoiceChange()
    val status = currentStatus
    val sessionId = realtimeSessionId
    val lease = realtimeRequestLease
    realtimeSessionId = null
    realtimeSessionKey = null
    realtimeRequestLease = null
    audioInputGeneration.incrementAndGet()
    onAppliedAudioInputChanged(null)
    val cleared =
      realtimePlayoutSession?.let {
        it.active = false
        if (realtimePlayoutDelegate.isInitialized()) realtimePlayout.clear(it, acknowledge = false) else null
      }
    audioRetirement.retire(realtimeCaptureJob, realtimeAudioInput, cleared)
    realtimeAudioInput = null
    realtimePlayoutSession = null
    realtimeCaptureJob = null
    realtimeCaptureReady = null
    realtimeAppendJob?.cancel()
    realtimeAppendJob = null
    if (!preserveVoiceChange) realtimeCapturePause = null
    realtimeOutputSuppressed = false
    realtimeOutputTurn = null
    pendingRealtimeOutputClear?.cancel()
    pendingRealtimeOutputClear = null
    realtimeAgentCoordinator.endSession(sessionId)
    realtimeUserEntryId = null
    realtimeUserEntryAwaitingFinalStartedAtMs = null
    realtimeAssistantEntryId = null
    setRealtimePlaying(false)
    if (preserveStatus) setStatus(status)
    _isListening.value = false
    if (closeSession && sessionId != null && lease != null) {
      gatewayWorkScope.launch {
        try {
          lease.closeTalkSession(sessionId, disposition)
        } catch (err: Throwable) {
          if (err !is CancellationException) Log.d(tag, "realtime close ignored: ${err.message ?: err::class.simpleName}")
        }
      }
    }
  }

  internal fun prepareRealtimeCapturePause(
    captureId: String,
    lease: GatewaySession.RequestLease?,
  ): suspend () -> Unit {
    val pause: RealtimeCapturePause
    val cancellationTurnId: String?
    val retirement: Deferred<Unit>
    val appendJob =
      synchronized(realtimeCapturePauseLock) {
        retireChimeLocked()
        nativeReplyFinished = false
        pause = RealtimeCapturePause(sessionId = realtimeSessionId, pttCaptureId = captureId)
        cancellationTurnId = realtimeOutputTurn?.id
        realtimeCapturePause = pause
        audioInputGeneration.incrementAndGet()
        onAppliedAudioInputChanged(null)
        realtimeOutputSuppressed = true
        stopRealtimePlayback()
        retirement = audioRetirement.retire(realtimeCaptureJob, realtimeAudioInput)
        realtimeAudioInput = null
        realtimeCaptureJob = null
        realtimeCaptureReady = null
        realtimeAppendJob.also { realtimeAppendJob = null }
      }
    return {
      audioRetirement.await(retirement)
      appendJob?.cancelAndJoin()
      // Stop input first so no frame can create new provider output while the
      // cancellation boundary is being established.
      if (
        !cancelRealtimeOutput(
          reason = "android-push-to-talk",
          sessionId = pause.sessionId,
          turnId = cancellationTurnId,
          lease = lease,
          isCurrent = { realtimeCapturePause === pause },
        )
      ) {
        synchronized(realtimeCapturePauseLock) {
          // Cancellation can finish after Off/On has admitted a replacement relay.
          if (realtimeCapturePause !== pause) return@synchronized
          Log.w(tag, "realtime output cancellation was not confirmed; closing relay")
          stopRealtimeRelay(preserveStatus = true)
          realtimeCapturePause = pause.copy(sessionId = null, restartRelay = true)
          realtimeOutputSuppressed = true
        }
      }
    }
  }

  private fun isRealtimeCapturePaused(): Boolean = synchronized(realtimeCapturePauseLock) { realtimeCapturePause != null }

  internal fun resumeRealtimeCaptureAfterPushToTalk(captureId: String) {
    val generation = startGeneration.get()
    val outcome =
      synchronized(realtimeCapturePauseLock) {
        val current = realtimeCapturePause ?: return@synchronized null
        if (current.pttCaptureId != captureId || activePttCaptureId != null) {
          return@synchronized null
        }
        if (!_isEnabled.value || stopRequested) {
          realtimeCapturePause = null
          return@synchronized null
        }
        // Native Talk has no relay ID. A completed PTT turn may have already
        // restarted it; cancellation and empty turns still need that restart.
        if (current.sessionId == null && (current.restartRelay || (!realtimeRelayModelSupported && !listeningMode))) {
          realtimeCapturePause = null
          return@synchronized RealtimeCaptureResume.Restart
        }
        val sessionId = current.sessionId
        if (sessionId == null || realtimeSessionId != sessionId) {
          realtimeCapturePause = null
          return@synchronized null
        }
        if (!isConnected()) return@synchronized RealtimeCaptureResume.Disconnected
        if (realtimeCaptureJob?.isActive == true || realtimeAppendJob?.isActive == true) {
          realtimeCapturePause = null
          return@synchronized null
        }
        realtimeCapturePause = null
        listeningMode = true
        _isListening.value = !_isMicrophoneMuted.value
        setStatus(nativeText("Listening"))
        startRealtimeCaptureLocked(sessionId)
        null
      }
    when (outcome) {
      null -> {
        return
      }

      RealtimeCaptureResume.Restart -> {
        start()
      }

      RealtimeCaptureResume.Disconnected -> {
        disableRealtimeModeAndNotifyOwner(generation, nativeText("Gateway not connected"))
      }
    }
  }

  private fun upsertRealtimeConversation(
    role: VoiceConversationRole,
    text: String,
    isFinal: Boolean,
  ) {
    var entryId =
      when (role) {
        VoiceConversationRole.User -> realtimeUserEntryId
        VoiceConversationRole.Assistant -> realtimeAssistantEntryId
      }
    if (role == VoiceConversationRole.Assistant) {
      finishRealtimeConversationEntry(VoiceConversationRole.User)
    }
    val shouldStartNewUserEntry =
      role == VoiceConversationRole.User &&
        entryId != null &&
        shouldStartNewRealtimeUserEntry(entryId, text, isFinal)
    if (
      role == VoiceConversationRole.User &&
      (entryId == null || shouldStartNewUserEntry)
    ) {
      finishRealtimeConversationEntry(VoiceConversationRole.Assistant)
    }
    if (shouldStartNewUserEntry) {
      finishRealtimeConversationEntry(VoiceConversationRole.User)
      entryId = null
      realtimeUserEntryAwaitingFinalStartedAtMs = null
    }
    val resolvedEntryId =
      if (entryId == null) {
        _conversation.appendVoiceEntry(role = role, text = text.trimStart(), isStreaming = !isFinal)
      } else {
        _conversation.updateVoiceEntry(entryId) { entry ->
          entry.copy(text = mergeRealtimeTranscriptText(entry.text, text, isFinal), isStreaming = !isFinal)
        }
        entryId
      }
    when (role) {
      VoiceConversationRole.User -> {
        realtimeUserEntryId = if (isFinal) null else resolvedEntryId
        realtimeUserEntryAwaitingFinalStartedAtMs = null
      }

      VoiceConversationRole.Assistant -> {
        realtimeAssistantEntryId = if (isFinal) null else resolvedEntryId
      }
    }
  }

  private fun finishRealtimeConversationEntry(role: VoiceConversationRole) {
    val entryId =
      when (role) {
        VoiceConversationRole.User -> realtimeUserEntryId
        VoiceConversationRole.Assistant -> realtimeAssistantEntryId
      } ?: return
    var wasStreaming = false
    _conversation.updateVoiceEntry(entryId) { entry ->
      wasStreaming = entry.isStreaming
      entry.copy(isStreaming = false)
    }
    if (wasStreaming && role == VoiceConversationRole.User) {
      realtimeUserEntryAwaitingFinalStartedAtMs = SystemClock.elapsedRealtime()
    }
    if (role == VoiceConversationRole.Assistant) realtimeAssistantEntryId = null
  }

  private fun shouldStartNewRealtimeUserEntry(
    entryId: String,
    incoming: String,
    isFinal: Boolean,
  ): Boolean {
    val entry = _conversation.value.firstOrNull { it.id == entryId } ?: return false
    if (entry.isStreaming) return false
    val existing = entry.text
    if (existing.isBlank() || incoming.isBlank()) return false
    if (incoming.first().isWhitespace()) return false
    if (incoming == existing || incoming.startsWith(existing) || existing.endsWith(incoming)) return false
    val awaitingFinalSince = realtimeUserEntryAwaitingFinalStartedAtMs
    if (isFinal && awaitingFinalSince != null) {
      val elapsedMs = SystemClock.elapsedRealtime() - awaitingFinalSince
      if (elapsedMs <= realtimeUserFinalRewriteGraceMs && looksLikeTranscriptReplacement(existing, incoming)) {
        return false
      }
    }
    return true
  }

  private fun mergeRealtimeTranscriptText(
    existing: String,
    incoming: String,
    isFinal: Boolean,
  ): String {
    if (existing.isBlank()) return incoming.trimStart()
    if (incoming.isEmpty()) return existing
    if (incoming == existing || existing.endsWith(incoming)) return existing
    if (incoming.startsWith(existing)) return incoming
    if (incoming.first().isWhitespace()) return existing + incoming
    if (isFinal && looksLikeTranscriptReplacement(existing, incoming)) return incoming
    val overlap = findTranscriptTextOverlap(existing, incoming)
    val suffix = if (overlap > 0) incoming.drop(overlap) else incoming
    if (suffix.isEmpty()) return existing
    val separator =
      if (overlap > 0 || !shouldInsertTranscriptSpace(existing, suffix)) {
        ""
      } else {
        " "
      }
    return existing + separator + suffix
  }

  private fun looksLikeTranscriptReplacement(
    existing: String,
    incoming: String,
  ): Boolean {
    val existingWords = transcriptWords(existing)
    val incomingWords = transcriptWords(incoming)
    if (existingWords.isEmpty() || incomingWords.isEmpty()) return false
    if (existingWords[0] != incomingWords[0]) return false
    if (existingWords.size > 1 && incomingWords.size > 1 && existingWords[1] == incomingWords[1]) return true
    val existingText = normalizeTranscriptText(existing)
    val incomingText = normalizeTranscriptText(incoming)
    val commonPrefix = commonPrefixLength(existingText, incomingText)
    val shortest = minOf(existingText.length, incomingText.length)
    return commonPrefix >= 6 && commonPrefix.toDouble() / shortest.toDouble() >= 0.45
  }

  private fun transcriptWords(value: String): List<String> =
    Regex("""[\p{L}\p{N}]+""")
      .findAll(value.lowercase(Locale.ROOT))
      .map { it.value }
      .toList()

  private fun normalizeTranscriptText(value: String): String = value.lowercase(Locale.ROOT).replace(Regex("""\s+"""), " ").trim()

  private fun commonPrefixLength(
    left: String,
    right: String,
  ): Int {
    val max = minOf(left.length, right.length)
    var index = 0
    while (index < max && left[index] == right[index]) {
      index += 1
    }
    return index
  }

  private fun findTranscriptTextOverlap(
    existing: String,
    incoming: String,
  ): Int {
    val base = existing.lowercase(Locale.ROOT)
    val next = incoming.lowercase(Locale.ROOT)
    return (minOf(base.length, next.length) downTo 3)
      .firstOrNull { length -> base.endsWith(next.take(length)) } ?: 0
  }

  private fun shouldInsertTranscriptSpace(
    existing: String,
    incoming: String,
  ): Boolean {
    val last = existing.lastOrNull() ?: return false
    val first = incoming.firstOrNull() ?: return false
    if (last.isWhitespace() || first.isWhitespace()) return false
    return first.isLetterOrDigit() &&
      (last.isLetterOrDigit() || transcriptSpaceAfterPunctuation.contains(last))
  }

  private val transcriptSpaceAfterPunctuation =
    setOf('.', '!', '?', ',', ':', ';', ')', ']', '}', '"', '\'', '’', '”')

  private fun startPushToTalkRecognition(
    captureId: String,
    firstCandidate: PushToTalkRecognitionCandidate? = null,
  ) = synchronized(realtimeCapturePauseLock) {
    if (activePttCaptureId != captureId || pttReleaseCompletion != null || stopRequested) return@synchronized
    check(!_isEnabled.value || !_isMicrophoneMuted.value) { "Talk microphone is muted" }
    val recognizerInstance = recognizer ?: error("Speech recognizer unavailable")
    var lastFailure: Throwable? = null
    // API 33 adds segmented callbacks and caller-owned audio; older devices retain the restarting rung.
    val candidates =
      pushToTalkRecognitionCandidates(
        supportsSegmentedRecognition = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU,
        first = firstCandidate,
      )
    for (candidate in candidates) {
      try {
        val rung =
          when (candidate) {
            PushToTalkRecognitionCandidate.RawAudioSegmented -> {
              PushToTalkRecognitionRung.RawAudioSegmented(openSpeechRecognitionAudioSource(gatewayWorkScope))
            }

            PushToTalkRecognitionCandidate.SilenceSegmented -> {
              PushToTalkRecognitionRung.SilenceSegmented
            }

            PushToTalkRecognitionCandidate.RestartingSingleSession -> {
              PushToTalkRecognitionRung.RestartingSingleSession
            }
          }
        pttRecognitionRung = rung
        recognizerInstance.startListening(recognizerIntent(rung))
        _isListening.value = true
        setStatus(nativeText("Listening (PTT)"))
        return@synchronized
      } catch (err: Throwable) {
        lastFailure = err
        closePushToTalkRung()
        Log.w(tag, "PTT recognizer rung failed captureId=$captureId rung=$candidate: ${err.message}")
      }
    }
    throw lastFailure ?: IllegalStateException("Speech recognizer unavailable")
  }

  private fun recognizerIntent(rung: PushToTalkRecognitionRung = PushToTalkRecognitionRung.RestartingSingleSession): Intent =
    Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
      putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
      putExtra(RecognizerIntent.EXTRA_LANGUAGE, resolvedSpeechLocaleTag())
      putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
      putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 3)
      putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, context.packageName)
      when (rung) {
        is PushToTalkRecognitionRung.RawAudioSegmented -> {
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE, rung.source.readDescriptor)
            putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_CHANNEL_COUNT, 1)
            putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_ENCODING, AudioFormat.ENCODING_PCM_16BIT)
            putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_SAMPLING_RATE, speechRecognitionSampleRateHz)
            putExtra(RecognizerIntent.EXTRA_SEGMENTED_SESSION, RecognizerIntent.EXTRA_AUDIO_SOURCE)
          }
        }

        PushToTalkRecognitionRung.SilenceSegmented,
        PushToTalkRecognitionRung.RestartingSingleSession,
        -> {
          // Cloud recognition tolerates natural speech and pauses better than on-device recognition.
          putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 2500)
          putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, 1800)
          if (rung == PushToTalkRecognitionRung.SilenceSegmented && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            putExtra(
              RecognizerIntent.EXTRA_SEGMENTED_SESSION,
              RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS,
            )
          }
        }
      }
    }

  private fun schedulePushToTalkRestart(
    delayMs: Long,
    advanceRung: Boolean,
  ) {
    val captureId = activePttCaptureId ?: return
    if (pttReleaseCompletion != null) return
    val rung = pttRecognitionRung ?: return
    val firstCandidate =
      if (!advanceRung) {
        rung.candidate
      } else {
        when (rung.candidate) {
          PushToTalkRecognitionCandidate.RawAudioSegmented -> PushToTalkRecognitionCandidate.SilenceSegmented

          PushToTalkRecognitionCandidate.SilenceSegmented,
          PushToTalkRecognitionCandidate.RestartingSingleSession,
          -> PushToTalkRecognitionCandidate.RestartingSingleSession
        }
      }
    val partial = pttLivePartial.trim()
    if (partial.isNotEmpty()) pttFinalSegments += partial
    pttLivePartial = ""
    closePushToTalkRung()
    restartJob?.cancel()
    restartJob =
      gatewayWorkScope.launch {
        delay(delayMs)
        mainHandler.post {
          synchronized(realtimeCapturePauseLock) {
            if (activePttCaptureId != captureId || pttReleaseCompletion != null || stopRequested) return@post
            try {
              startPushToTalkRecognition(captureId, firstCandidate)
            } catch (err: Throwable) {
              _isListening.value = false
              setTalkFailure(nativeText("Talk failed: \$message", err.message ?: err::class.simpleName.orEmpty()))
            }
          }
        }
      }
  }

  private fun closePushToTalkRung() =
    synchronized(realtimeCapturePauseLock) {
      (pttRecognitionRung as? PushToTalkRecognitionRung.RawAudioSegmented)?.source?.close()
      pttRecognitionRung = null
    }

  private fun startListeningInternal(markListening: Boolean) {
    if (_isEnabled.value && _isMicrophoneMuted.value) return
    val r = recognizer ?: return
    val intent = recognizerIntent()
    if (markListening) {
      setStatus(nativeText("Listening"))
      _isListening.value = !_isMicrophoneMuted.value
    }
    r.startListening(intent)
  }

  private fun scheduleRestart(delayMs: Long = 350) {
    if (stopRequested || _isMicrophoneMuted.value) return
    restartJob?.cancel()
    restartJob =
      gatewayWorkScope.launch {
        delay(delayMs)
        mainHandler.post {
          if (stopRequested || _isMicrophoneMuted.value) return@post
          try {
            recognizer?.cancel()
            val shouldListen = listeningMode
            val shouldInterrupt = _isSpeaking.value && interruptOnSpeech && shouldAllowSpeechInterrupt()
            if (!shouldListen && !shouldInterrupt) return@post
            startListeningInternal(markListening = shouldListen)
          } catch (_: Throwable) {
            // handled by onError
          }
        }
      }
  }

  private fun handleTranscript(
    text: String,
    isFinal: Boolean,
  ) {
    val trimmed = text.trim()
    nativeMuteCompletion?.let { completion ->
      if (!completion.isCompleted && trimmed.isNotEmpty()) {
        if (isFinal) {
          pttFinalSegments += trimmed
          pttLivePartial = ""
        } else {
          pttLivePartial = trimmed
        }
      }
      return
    }
    if (activePttCaptureId == null) {
      if (_isSpeaking.value && interruptOnSpeech) {
        if (shouldInterrupt(trimmed)) {
          cancelActivePlayback()
        }
        return
      }
      if (!_isListening.value) return
    }
    if (trimmed.isEmpty()) return

    // A recognizer final ends one session, not the Talk turn. Keep its words when
    // recognition restarts before the silence monitor submits the whole turn.
    if (isFinal) {
      pttFinalSegments += trimmed
      pttLivePartial = ""
    } else {
      pttLivePartial = trimmed
    }
    if (activePttCaptureId == null) liveTranscript.value = PushToTalkTranscriptMerger.merge(pttFinalSegments, pttLivePartial)
    lastHeardAtMs = SystemClock.elapsedRealtime()
  }

  private fun startSilenceMonitor(captureId: String? = null) {
    silenceJob?.cancel()
    silenceJob =
      gatewayWorkScope.launch {
        while (activePttCaptureId == captureId && (_isEnabled.value || pttAutoStopEnabled)) {
          delay(200)
          checkSilence(captureId)
        }
      }
  }

  private suspend fun checkSilence(captureId: String?) {
    if (activePttCaptureId != captureId) return
    if (!_isListening.value) return
    val transcript = PushToTalkTranscriptMerger.merge(pttFinalSegments, pttLivePartial)
    if (transcript.isEmpty()) return
    val lastHeard = lastHeardAtMs ?: return
    val elapsed = SystemClock.elapsedRealtime() - lastHeard
    if (elapsed < silenceWindowMs) return
    if (captureId != null) {
      if (pttAutoStopEnabled) {
        if (pttReleaseCompletion != null) return
        endPushToTalk(captureId)
      }
      return
    }
    // Native silence detection runs on IO, while mute can claim the same words
    // from the UI. Publish the claim under their shared lock before either path
    // can submit/cancel a finalizer; a submitted turn must have exactly one owner.
    val claimed =
      synchronized(realtimeCapturePauseLock) {
        if (activePttCaptureId != null || !_isListening.value || !listeningMode || stopRequested) {
          false
        } else {
          listeningMode = false
          _isListening.value = false
          true
        }
      }
    if (claimed) finalizeTranscript(transcript)
  }

  private suspend fun finalizeTranscript(transcript: String) {
    val generation = startGeneration.get()
    var spokenToEnd = false
    listeningMode = false
    _isListening.value = false
    _conversation.appendVoiceEntry(role = VoiceConversationRole.User, text = transcript)
    setStatus(nativeText("Thinking…"), awaitingAgent = true)
    clearRecognizedTranscript()
    // Do not start synthesis while native recognition is still queued for teardown on Main.
    retireRecognizer()
    audioRetirement.await()

    try {
      ensureConfigLoaded()
      currentCoroutineContext().ensureActive()
      if (!isConnected()) {
        setStatus(nativeText("Gateway not connected"))
        Log.w(tag, "finalize: gateway not connected")
        return
      }
      val startedAt = System.currentTimeMillis().toDouble() / 1000.0
      // Outside global storage, chat.send redirects the literal global address to main.
      if (nativeSessionKey.equals("global", true) && session.sessionRouting?.mainSessionKey != "global") {
        setTurnFailure(nativeText("Chat error"))
        return
      }
      val ack = sendChat(transcript)
      val runId = ack.runId ?: throw IllegalStateException("chat.send returned no run id")
      if (ack.isTerminalFailure) {
        if (ack.normalizedStatus == "error") setTurnFailure(nativeText("Chat error")) else setStatus(nativeText("Aborted"))
        return
      }
      val ok = if (ack.isTerminalSuccess) true else waitForChatFinal(runId)
      if (!ok) {
        Log.w(tag, "chat final timeout runId=$runId; attempting history fallback")
      }
      // Use text cached from the final event first — avoids chat.history polling
      val assistant =
        synchronized(completedRunsLock) { completedRunTexts.remove(runId) }
          ?: waitForAssistantText(
            chatSendAckHistorySinceSeconds(ack, startedAt),
            if (ok) 12_000 else 25_000,
          )
      if (assistant.isNullOrBlank()) {
        setTurnFailure(nativeText("No reply"))
        Log.w(tag, "assistant text timeout runId=$runId")
        return
      }
      val spokenReply = TalkDirectiveParser.parse(assistant).stripped.trim()
      if (spokenReply.isNotEmpty()) _conversation.appendVoiceEntry(role = VoiceConversationRole.Assistant, text = spokenReply)
      val playbackToken = cancelActivePlayback()
      // Muting owns only this reply's audio. Stopping capture still cancels the
      // parent turn and must never restart listening over a replacement PTT hold.
      supervisorScope {
        val playback = async { playAssistant(assistant, playbackToken) }
        try {
          val failure = playback.await()
          failure?.let { setTurnFailure(it, unspokenReply = spokenReply) }
          spokenToEnd =
            failure == null && playbackEnabled && playbackToken == playbackGeneration.get() &&
            spokenReply.isNotEmpty()
        } catch (err: CancellationException) {
          currentCoroutineContext().ensureActive()
        }
      }
    } catch (err: Throwable) {
      if (err is CancellationException) {
        Log.d(tag, "finalize speech cancelled")
        return
      }
      setTurnFailure(nativeText("Talk failed: \$message", err.message ?: err::class.simpleName.orEmpty()))
      Log.w(tag, "finalize failed: ${err.message ?: err::class.simpleName}")
    } finally {
      if (currentCoroutineContext().isActive) {
        synchronized(realtimeCapturePauseLock) {
          if (_isEnabled.value && startGeneration.get() == generation && realtimeCapturePause == null) {
            nativeReplyFinished = callReachedListening && spokenToEnd
            start()
          }
        }
      }
    }
  }

  private suspend fun awaitPushToTalkRelease(captureId: String) {
    if (activePttCaptureId != captureId) return
    restartJob?.cancel()
    restartJob = null
    val rung = pttRecognitionRung ?: return
    // onResults, onError, and onEndOfSegmentedSession normally arrive well under a second,
    // so typical release latency is unchanged. The five-second bound only caps pathological recognizers;
    // leaving early truncates final words, which is worse than waiting.
    pttReleaseCompletion?.let { existing ->
      awaitPushToTalkReleaseCompletion(existing, pushToTalkReleaseGraceMs)
      return
    }
    if (!_isListening.value || recognizer == null) return

    val completion = CompletableDeferred<Unit>()
    pttReleaseCompletion = completion
    _isListening.value = false
    (rung as? PushToTalkRecognitionRung.RawAudioSegmented)?.source?.requestFinish()
    // EXTRA_AUDIO_SOURCE is optional: a service may ignore the pipe and run its own mic,
    // so closing our AudioRecord alone would leave it listening past release. stopListening
    // forces its endpointer; for pipe-consuming services it is redundant after EOF.
    runCatching { recognizer?.stopListening() }.onFailure { completion.complete(Unit) }
    awaitPushToTalkReleaseCompletion(completion, pushToTalkReleaseGraceMs)
    if (pttReleaseCompletion === completion) {
      pttReleaseCompletion = null
    }
  }

  private suspend fun drainPushToTalkReleaseBeforeBegin() {
    val deadline = SystemClock.elapsedRealtime() + pushToTalkReleaseDrainTimeoutMs
    while (true) {
      val remainingMs = deadline - SystemClock.elapsedRealtime()
      val release = pttReleaseCompletion
      if (release != null && remainingMs > 0) {
        awaitPushToTalkReleaseCompletion(release, remainingMs)
      }
      if (activePttCaptureId == null && pttReleaseCompletion == null) return
      if (SystemClock.elapsedRealtime() >= deadline) return
      yield()
    }
  }

  private suspend fun awaitPushToTalkReleaseCompletion(
    completion: CompletableDeferred<Unit>,
    timeoutMs: Long,
  ) {
    try {
      withTimeoutOrNull(timeoutMs) { completion.await() }
    } catch (err: CancellationException) {
      if (completion.isCancelled && currentCoroutineContext().isActive) return
      throw err
    }
  }

  private fun clearPushToTalkRecognition(captureId: String): ClearedPushToTalkCapture? {
    val (cleared, release) =
      synchronized(realtimeCapturePauseLock) {
        if (activePttCaptureId != captureId) return null
        val transcript = PushToTalkTranscriptMerger.merge(pttFinalSegments, pttLivePartial)
        val completion = pttCompletion
        pttTimeoutJob?.cancel()
        pttTimeoutJob = null
        pttAutoStopEnabled = false
        pttCompletion = null
        val release = pttReleaseCompletion
        pttReleaseCompletion = null
        activePttCaptureId = null
        _isListening.value = false
        listeningMode = false
        retireRecognizer()
        closePushToTalkRung()
        clearRecognizedTranscript()
        ClearedPushToTalkCapture(transcript = transcript, completion = completion) to release
      }
    release?.cancel()
    return cleared
  }

  private fun clearRecognizedTranscript() {
    pttFinalSegments.clear()
    pttLivePartial = ""
    liveTranscript.value = ""
    lastHeardAtMs = null
  }

  private fun finishPushToTalk(
    payload: TalkPttStopPayload,
    completion: CompletableDeferred<TalkPttStopPayload>?,
  ): TalkPttStopPayload {
    completion?.complete(payload)
    return payload
  }

  private fun finishClearedPushToTalk(
    captureId: String,
    cleared: ClearedPushToTalkCapture,
    status: String,
    transcript: String? = null,
    statusText: NativeText = if (_isEnabled.value) nativeText("Listening") else nativeText("Ready"),
  ): TalkPttStopPayload {
    setStatus(statusText)
    resumeRealtimeCaptureAfterPushToTalk(captureId)
    return finishPushToTalk(
      TalkPttStopPayload(captureId = captureId, transcript = transcript, status = status),
      cleared.completion,
    )
  }

  private fun clearFinishingPushToTalk(
    captureId: String,
    job: Job,
  ): Boolean =
    synchronized(finishingPttLock) {
      if (finishingPttCaptureId != captureId || finishingPttJob !== job) {
        return@synchronized false
      }
      finishingPttCaptureId = null
      finishingPttJob = null
      true
    }

  private fun nativeChatKey(key: String): String {
    if (finishingPttCaptureId != null || !_isEnabled.value) return key
    return selectedChatKey?.takeIf { it == resolvedCallKey } ?: key
  }

  private fun kotlinx.serialization.json.JsonObjectBuilder.putChatAddress(key: String) {
    val raw = nativeChatKey(key)
    put("sessionKey", JsonPrimitive(raw))
    if (raw != key) put("agentId", JsonPrimitive(key.substringAfter("agent:").substringBefore(':')))
  }

  private suspend fun resolveChatKey(
    lease: GatewaySession.RequestLease,
    key: String,
    raw: String,
  ): String? {
    // sessions.resolve is an operator.read method deliberately omitted from hello.
    if (!key.startsWith("agent:")) return null
    val owner = key.substringAfter("agent:").substringBefore(':')
    val params =
      buildJsonObject {
        put("key", JsonPrimitive(raw))
        put("agentId", JsonPrimitive(owner))
        put("allowMissing", JsonPrimitive(true))
      }
    val response =
      try {
        lease.request("sessions.resolve", params.toString())
      } catch (err: GatewayRequestRejected) {
        if (err.gatewayError.code != "INVALID_REQUEST") throw err
        if (err.gatewayError.message.contains("unexpected property 'agentId'")) {
          check(raw == key) { "Select an agent conversation to start Talk." }
          return null
        }
        if (!err.gatewayError.message.contains("allowMissing")) throw err
        val legacy = JsonObject(params - "allowMissing")
        try {
          lease.request("sessions.resolve", legacy.toString())
        } catch (legacyError: GatewayRequestRejected) {
          val error = legacyError.gatewayError
          if (error.code == "INVALID_REQUEST" && error.message.startsWith("No session found:")) return null
          throw legacyError
        }
      }
    val result = json.parseToJsonElement(response).asObjectOrNull() ?: return null
    val resolved = result["key"].asJsonStringOrNull() ?: return null
    val resolvedOwner = result["agentId"].asJsonStringOrNull()
    if (resolvedOwner == null) {
      if (resolved.startsWith("agent:$owner:")) return resolved
      check(resolved != raw || raw == key) { "Cannot confirm the owner of this saved conversation" }
      return null
    }
    check(resolvedOwner == owner) { "Talk conversation owner changed" }
    return resolved
  }

  private suspend fun sendChat(message: String): ChatSendAck {
    val sessionKey = synchronized(realtimeCapturePauseLock) { nativeSessionKey }
    val runId = UUID.randomUUID().toString()
    armPendingRun(runId)
    try {
      val lease =
        session.captureRequestLease(gatewayStableId()?.trim()?.takeIf { it.isNotEmpty() })
          ?: throw GatewayRequestNotEnqueued("not connected")
      val params =
        buildJsonObject {
          putChatAddress(sessionKey)
          put("message", JsonPrimitive(message))
          // Omit the run deadline so the Gateway's configured agent timeout applies.
          put("idempotencyKey", JsonPrimitive(runId))
          if (lease.supportsCapability("talk-chat-settings")) put("useTalkSettings", JsonPrimitive(true))
        }
      val res =
        lease.requestAwaitingStartup("chat.send", params.toString()) { enqueue ->
          synchronized(realtimeCapturePauseLock) {
            if (nativeSessionKey != sessionKey) throw CancellationException("Talk session changed")
            enqueue()
          }
        }
      val parsed = parseChatSendAck(json, res)
      val actualRunId = parsed.runId ?: runId
      if (actualRunId != runId) {
        pendingRunId = actualRunId
      }
      if (parsed.isTerminal) {
        clearPendingRun(actualRunId)
      }
      return parsed.copy(runId = actualRunId)
    } catch (err: Throwable) {
      clearPendingRun(runId)
      throw err
    }
  }

  internal suspend fun waitForChatFinal(runId: String): Boolean {
    consumeRunCompletion(runId)?.let { return it }
    val deferred = (if (pendingRunId == runId) pendingFinal else null) ?: armPendingRun(runId)

    consumeRunCompletion(runId)?.let { return it }

    val sessionKey = nativeSessionKey
    return coroutineScope {
      // History backs up missed events; a slow probe must not delay completion or Stop.
      val observer =
        launch {
          try {
            do {
              delay(chatFinalWaitMs)
            } while (isRunInFlight(sessionKey, runId))
          } catch (_: Exception) {
            currentCoroutineContext().ensureActive()
            // An unavailable snapshot falls through to the existing reply-history recovery.
          }
          deferred.complete(false)
        }
      try {
        deferred.await()
      } finally {
        observer.cancel()
        clearPendingRun(runId)
      }
    }
  }

  private suspend fun isRunInFlight(
    sessionKey: String,
    runId: String,
  ): Boolean {
    val params =
      buildJsonObject {
        putChatAddress(sessionKey)
        put("limit", JsonPrimitive(1))
      }
    val root = json.parseToJsonElement(requestGateway("chat.history", params.toString())).asObjectOrNull() ?: return false
    return root["inFlightRun"].asObjectOrNull()?.get("runId").asJsonStringOrNull() == runId
  }

  private fun armPendingRun(runId: String): CompletableDeferred<Boolean> {
    pendingFinal?.cancel()
    val deferred = CompletableDeferred<Boolean>()
    pendingRunId = runId
    pendingFinal = deferred
    return deferred
  }

  private fun clearPendingRun(runId: String) {
    if (pendingRunId == runId) {
      pendingFinal = null
      pendingRunId = null
    }
  }

  private fun <T> LinkedHashMap<String, T>.cacheRunValue(
    runId: String,
    value: T,
  ) {
    synchronized(completedRunsLock) {
      this[runId] = value
      while (size > maxCachedRunCompletions) {
        remove(keys.first())
      }
    }
  }

  private fun consumeRunCompletion(runId: String): Boolean? = synchronized(completedRunsLock) { completedRunStates.remove(runId) }

  private suspend fun waitForAssistantText(
    sinceSeconds: Double?,
    timeoutMs: Long,
  ): String? {
    val deadline = SystemClock.elapsedRealtime() + timeoutMs
    while (SystemClock.elapsedRealtime() < deadline) {
      val text = fetchLatestAssistantText(sinceSeconds)
      if (!text.isNullOrBlank()) return text
      delay(300)
    }
    return null
  }

  private suspend fun fetchLatestAssistantText(
    sinceSeconds: Double? = null,
  ): String? {
    val key = nativeSessionKey
    val params = buildJsonObject { putChatAddress(key) }
    val res = requestGateway("chat.history", params.toString())
    val root = json.parseToJsonElement(res).asObjectOrNull() ?: return null
    val messages = root["messages"] as? JsonArray ?: return null
    for (item in messages.reversed()) {
      val obj = item.asObjectOrNull() ?: continue
      if (obj["role"].asJsonStringOrNull() != "assistant") continue
      if (sinceSeconds != null) {
        val timestamp = parseJsonDouble(obj, "timestamp")
        if (timestamp != null && !TalkModeRuntime.isMessageTimestampAfter(timestamp, sinceSeconds)) continue
      }
      val content = obj["content"] as? JsonArray ?: continue
      val text =
        content
          .mapNotNull { entry ->
            entry
              .asObjectOrNull()
              ?.get("text")
              ?.asJsonStringOrNull()
              ?.trim()
          }.filter { it.isNotEmpty() }
      if (text.isNotEmpty()) return text.joinToString("\n")
    }
    return null
  }

  /** Returns the playback failure, which the caller may raise as a notice. */
  private suspend fun playAssistant(
    text: String,
    playbackToken: Long,
  ): NativeText? {
    ensureConfigLoaded()
    val lease = PlaybackLease(playbackToken, checkNotNull(coroutineContext[Job]))
    var shouldResumeAfterSpeak = false
    var failure: NativeText? = null
    try {
      synchronized(playbackLock) {
        ensurePlaybackActive(playbackToken)
        if (!lease.job.isActive) throw CancellationException("assistant speech cancelled")
        localPlayback = lease
      }
      shouldResumeAfterSpeak = true
      onBeforeSpeak()
      ensurePlaybackActive(playbackToken)
      val parsed = TalkDirectiveParser.parse(text)
      if (parsed.unknownKeys.isNotEmpty()) Log.w(tag, "Unknown talk directive keys: count=${parsed.unknownKeys.size}")
      val requestedDirective = parsed.directive
      val cleaned = parsed.stripped.trim()
      if (cleaned.isEmpty()) return null
      val provider = configCache.get().value.speechProvider
      val directive =
        synchronized(playbackLock) {
          ensurePlaybackActive(playbackToken)
          lastSpokenText = cleaned
          setStatus(nativeText("Generating voice…"), awaitingAgent = true)
          (requestedDirective ?: TalkDirective()).copy(
            voiceId = requestedDirective?.voiceId ?: currentVoice?.takeIf { it.first == provider }?.second,
          )
        }
      try {
        when (val result = talkSpeakClient.synthesize(text = cleaned, directive = directive)) {
          is TalkSpeakResult.Success -> {
            synchronized(playbackLock) {
              ensurePlaybackActive(playbackToken)
              if (requestedDirective?.voiceId != null && requestedDirective.once != true) {
                currentVoice = result.provider to requestedDirective.voiceId
              }
            }
            markAudioPlaybackStarting(playbackToken)
            talkAudioPlayer.play(result.audio)
            ensurePlaybackActive(playbackToken)
          }

          is TalkSpeakResult.FallbackToLocal -> {
            Log.d(tag, "talk.speak unavailable; using local TTS: ${result.message}")
            ensurePlaybackActive(playbackToken)
            systemSpeech.speak(
              text = cleaned,
              locale = TalkModeRuntime.validatedLanguage(directive.language)?.let(Locale::forLanguageTag) ?: Locale.getDefault(),
              speechRate = (TalkModeRuntime.resolveSpeed(directive.speed, directive.rateWpm) ?: 1.0).toFloat(),
              beforeSpeak = { markAudioPlaybackStarting(playbackToken) },
            )
            ensurePlaybackActive(playbackToken)
          }

          is TalkSpeakResult.Failure -> {
            throw IllegalStateException(result.message)
          }
        }
      } catch (err: Throwable) {
        if (err is CancellationException || !playbackEnabled || playbackToken != playbackGeneration.get()) {
          Log.d(tag, "assistant speech cancelled")
          return null
        }
        failure = nativeText("Speak failed: \$message", err.message ?: err::class.simpleName.orEmpty())
        Log.w(tag, "talk playback failed: ${err.message ?: err::class.simpleName}")
      }
    } finally {
      synchronized(playbackLock) {
        // Cancellation does not join: an old caller can finish after its replacement.
        if (localPlayback === lease) {
          localPlayback = null
          publishSpeakingState()
          failure?.let { setStatus(it) }
        }
      }
      try {
        lease.releaseAudioFocus?.invoke()
      } finally {
        if (shouldResumeAfterSpeak) {
          withContext(NonCancellable) {
            onAfterSpeak()
          }
        }
      }
    }
    return failure
  }

  private fun cancelActivePlayback(): Long {
    val (token, activeJob) =
      synchronized(playbackLock) {
        val token = playbackGeneration.incrementAndGet()
        val job = localPlayback?.job
        localPlayback = null
        publishSpeakingState()
        token to job
      }
    // SystemSpeech's beforeSpeak callback takes playbackLock; never reverse that edge.
    activeJob?.cancel()
    talkAudioPlayer.stop()
    systemSpeech.stop()
    return token
  }

  private fun setRealtimePlaying(playing: Boolean) =
    synchronized(playbackLock) {
      realtimePlaying = playing
      publishSpeakingState()
    }

  // Called under playbackLock; the capture gate reads the same local playback fact.
  // Either source can keep speaking after the other source completes or is cancelled.
  private fun publishSpeakingState() {
    localMediaPlaybackActive = localPlayback?.phase == PlaybackPhase.Playing
    _isSpeaking.value = realtimePlaying || localMediaPlaybackActive
  }

  private fun markAudioPlaybackStarting(playbackToken: Long) {
    synchronized(playbackLock) {
      ensurePlaybackActive(playbackToken)
      val lease = localPlayback
      if (lease?.token != playbackToken || !lease.job.isActive) throw CancellationException("assistant speech cancelled")
      lease.phase = PlaybackPhase.Playing
      publishSpeakingState()
      setStatus(nativeText("Speaking…"))
      requestAudioFocusForTts(lease)
    }
    ensureInterruptListener()
  }

  fun stopTts() {
    val lease = session.captureRequestLease(gatewayStableId())
    synchronized(realtimeCapturePauseLock) {
      val sessionId = realtimeSessionId
      val output = realtimeOutputTurn
      realtimeOutputSuppressed = true
      stopRealtimePlayback()
      setStatus(currentStatus.copy(text = nativeText("Listening"), state = TalkStatusState.Active, awaitingAgent = false))
      if (sessionId != null && output?.id != null) {
        scope.launch {
          cancelRealtimeOutput(
            reason = "android-stop-tts",
            sessionId = sessionId,
            turnId = output.id,
            lease = lease,
            isCurrent = { realtimeSessionId == sessionId && realtimeOutputTurn === output },
          )
        }
      }
    }
    cancelActivePlayback()
  }

  private suspend fun cancelRealtimeOutput(
    reason: String,
    sessionId: String?,
    turnId: String?,
    lease: GatewaySession.RequestLease?,
    isCurrent: () -> Boolean,
  ): Boolean =
    realtimeOutputCancellationMutex.withLock {
      sessionId ?: return@withLock true
      turnId ?: return@withLock false
      lease ?: return@withLock false
      val clear = CompletableDeferred<String?>()
      synchronized(realtimeCapturePauseLock) {
        if (!isCurrent() || !lease.isCurrent()) return@withLock false
        pendingRealtimeOutputClear = clear
      }
      try {
        val params =
          buildJsonObject {
            put("sessionId", JsonPrimitive(sessionId))
            put("reason", JsonPrimitive(reason))
            put("turnId", JsonPrimitive(turnId))
          }
        val response =
          lease.request("talk.session.cancelOutput", params.toString(), timeoutMs = 5_000) { enqueue ->
            synchronized(realtimeCapturePauseLock) {
              if (!isCurrent()) throw CancellationException("realtime output owner replaced")
              enqueue()
            }
          }
        val result = requireAcceptedRealtimeOutputCancellation(response, turnId)
        if (result.status == "stale" || result.status == "idle") return@withLock true
        // The response confirms provider cancellation; clear confirms that the
        // old playback boundary reached Android before capture can resume.
        val clearedTurnId = withTimeout(2_000) { clear.await() }
        check(clearedTurnId == turnId) {
          "talk.session.cancelOutput clear turnId did not match"
        }
        true
      } catch (err: TimeoutCancellationException) {
        Log.d(tag, "realtime cancelOutput unconfirmed: ${err.message ?: "timeout"}")
        false
      } catch (err: CancellationException) {
        if (!currentCoroutineContext().isActive) throw err
        Log.d(tag, "realtime cancelOutput interrupted by relay shutdown")
        false
      } catch (err: Throwable) {
        Log.d(tag, "realtime cancelOutput failed: ${err.message ?: err::class.simpleName}")
        false
      } finally {
        synchronized(realtimeCapturePauseLock) {
          if (pendingRealtimeOutputClear === clear) pendingRealtimeOutputClear = null
        }
      }
    }

  internal fun shouldAllowSpeechInterrupt(): Boolean = listeningMode && !_isMicrophoneMuted.value && !isRealtimeCapturePaused()

  private fun requestAudioFocusForTts(lease: PlaybackLease) {
    if (realtimeAudioInput != null) return
    val am = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
    val req =
      AudioFocusRequest
        .Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
        .setAudioAttributes(speechPlaybackAttributes())
        .setOnAudioFocusChangeListener { change ->
          if (change == AudioManager.AUDIOFOCUS_LOSS || change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
            lease.job.cancel(CancellationException("audio focus lost"))
          }
        }.build()
    // Android keys focus by listener identity. Old cleanup and callbacks must
    // retain this playback's request rather than touching its replacement.
    lease.releaseAudioFocus = { am.abandonAudioFocusRequest(req) }
    val result = am.requestAudioFocus(req)
    Log.d(tag, "audio focus request result=$result")
  }

  private fun shouldInterrupt(transcript: String): Boolean {
    val trimmed = transcript.trim()
    if (trimmed.length < 3) return false
    val spoken = lastSpokenText?.lowercase()
    if (spoken != null && spoken.contains(trimmed.lowercase())) return false
    return true
  }

  private fun ensurePlaybackActive(playbackToken: Long) {
    if (!playbackEnabled || playbackToken != playbackGeneration.get()) {
      throw CancellationException("assistant speech cancelled")
    }
  }

  internal fun invalidateConfig() {
    configCache.updateAndGet { it.copy(loaded = false) }
  }

  private suspend fun ensureConfigLoaded() =
    configReloadMutex.withLock {
      if (configCache.get().loaded) return@withLock
      val loaded =
        try {
          val res = requestGateway("talk.config", "{}")
          val root = json.parseToJsonElement(res).asObjectOrNull()
          TalkConfigCache(TalkModeGatewayConfigParser.parse(root?.get("config").asObjectOrNull()), loaded = true)
        } catch (err: Throwable) {
          if (err is CancellationException) throw err
          TalkConfigCache()
        }
      // A config change during this read takes effect on the next explicit refresh or Talk restart.
      configCache.set(loaded)
    }

  private fun resolvedSpeechLocaleTag(): String = speechLocale ?: Locale.getDefault().toLanguageTag()

  private object TalkModeRuntime {
    fun resolveSpeed(
      speed: Double?,
      rateWpm: Int?,
    ): Double? {
      val resolved = if (rateWpm != null && rateWpm > 0) rateWpm.toDouble() / 175.0 else speed
      return resolved?.takeUnless { it <= 0.5 || it >= 2.0 }
    }

    fun validatedLanguage(value: String?): String? {
      val normalized = value?.trim()?.lowercase() ?: return null
      if (normalized.length != 2) return null
      if (!normalized.all { it in 'a'..'z' }) return null
      return normalized
    }

    fun isMessageTimestampAfter(
      timestamp: Double,
      sinceSeconds: Double,
    ): Boolean {
      val sinceMs = sinceSeconds * 1000
      return if (timestamp > 10_000_000_000) {
        timestamp >= sinceMs - 500
      } else {
        timestamp >= sinceSeconds - 0.5
      }
    }
  }

  private fun ensureInterruptListener() {
    if (!interruptOnSpeech || !_isEnabled.value || !shouldAllowSpeechInterrupt()) return
    // Starting a recognizer during finalization or a paused PTT turn can kill
    // TTS playback and compete with the realtime recorder for microphone ownership.
    mainHandler.post {
      synchronized(realtimeCapturePauseLock) {
        // Recheck after dispatch so a listener queued before PTT cannot reclaim
        // the microphone while the full PTT turn still owns it.
        if (stopRequested || !shouldAllowSpeechInterrupt()) return@post
        if (!SpeechRecognizer.isRecognitionAvailable(context)) return@post
        try {
          if (recognizer == null) {
            recognizer = SpeechRecognizer.createSpeechRecognizer(context).also { it.setRecognitionListener(recognitionListener(null, it)) }
          }
          recognizer?.cancel()
          startListeningInternal(markListening = false)
        } catch (_: Throwable) {
          // ignore
        }
      }
    }
  }

  private fun recognitionListener(
    captureId: String?,
    owner: SpeechRecognizer,
  ): RecognitionListener =
    object : SpeechRecognitionListenerAdapter() {
      override fun onReadyForSpeech(params: Bundle?) =
        withCurrentRecognition(owner, captureId) {
          // Only a live listening session may claim the status; a speech-interrupt
          // recognizer readying during playback must not touch Thinking state.
          if (activePttCaptureId != null && _isListening.value) {
            setStatus(nativeText("Listening (PTT)"))
          } else if (_isEnabled.value && _isListening.value) {
            setStatus(nativeText("Listening"))
            if (listeningMode && realtimeCapturePause == null) listeningChimeLocked(realtime = false)
          }
        }

      override fun onBeginningOfSpeech() {}

      // onResults/onError always follow end of speech and own the restart. Restarting here
      // cancels the session before its final hypothesis, and the cancel's ERROR_CLIENT clears
      // listening, so checkSilence never sends the transcript.
      override fun onEndOfSpeech() {}

      override fun onError(error: Int) =
        withCurrentRecognition(owner, captureId) {
          if (stopRequested) return@withCurrentRecognition
          nativeMuteCompletion?.let {
            it.complete(Unit)
            return@withCurrentRecognition
          }
          _isListening.value = false
          val pushToTalkActive = activePttCaptureId != null
          if (pushToTalkActive) {
            pttReleaseCompletion?.let {
              it.complete(Unit)
              return@withCurrentRecognition
            }
          }
          if (error == SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS) {
            setStatus(nativeText("Microphone permission required"))
            return@withCurrentRecognition
          }
          if (!pushToTalkActive &&
            (error == SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED || error == SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE)
          ) {
            // Restarting cannot install a language, so end Talk with the reason instead of looping.
            val language = resolvedSpeechLocaleTag()
            val failure =
              if (error == SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED) {
                nativeText(
                  "Speech recognition on this phone doesn’t support \$language. In the Control UI, set Settings → Talk → Speech locale to a supported language, then start Talk again.",
                  language,
                )
              } else {
                nativeText(
                  "Speech recognition on this phone hasn’t downloaded \$language. In the Control UI, set Settings → Talk → Speech locale to a downloaded language, then start Talk again.",
                  language,
                )
              }
            val generation = startGeneration.get()
            // The owner notification takes runtime locks, so it runs after this callback releases ours.
            mainHandler.post {
              if (startGeneration.get() != generation) return@post
              stop(TalkSessionCloseDisposition.Abort, userEndedTalk = false)
              disableRealtimeModeAndNotifyOwner(startGeneration.get(), failure)
            }
            return@withCurrentRecognition
          }

          setStatus(
            when (error) {
              SpeechRecognizer.ERROR_AUDIO -> nativeText("Audio error")

              SpeechRecognizer.ERROR_CLIENT -> nativeText("Client error")

              SpeechRecognizer.ERROR_NETWORK -> nativeText("Network error")

              SpeechRecognizer.ERROR_NETWORK_TIMEOUT -> nativeText("Network timeout")

              SpeechRecognizer.ERROR_NO_MATCH,
              SpeechRecognizer.ERROR_SPEECH_TIMEOUT,
              -> if (pushToTalkActive) nativeText("Listening (PTT)") else nativeText("Listening")

              SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> nativeText("Recognizer busy")

              SpeechRecognizer.ERROR_SERVER -> nativeText("Server error")

              else -> nativeText("Speech error (\$error)", error)
            },
          )
          if (pushToTalkActive) {
            schedulePushToTalkRestart(
              delayMs = 600L,
              advanceRung = pttRecognitionRung !is PushToTalkRecognitionRung.RestartingSingleSession,
            )
            return@withCurrentRecognition
          }
          scheduleRestart(delayMs = 600)
        }

      override fun onResults(results: Bundle?) =
        withCurrentRecognition(owner, captureId) {
          val list = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION).orEmpty()
          list.firstOrNull()?.let { handleTranscript(it, isFinal = true) }
          nativeMuteCompletion?.let {
            it.complete(Unit)
            return@withCurrentRecognition
          }
          if (activePttCaptureId != null) {
            _isListening.value = false
            pttReleaseCompletion?.let {
              it.complete(Unit)
              return@withCurrentRecognition
            }
            schedulePushToTalkRestart(
              delayMs = pushToTalkRestartDelayMs,
              advanceRung = pttRecognitionRung !is PushToTalkRecognitionRung.RestartingSingleSession,
            )
            return@withCurrentRecognition
          }
          scheduleRestart()
        }

      override fun onPartialResults(partialResults: Bundle?) =
        withCurrentRecognition(owner, captureId) {
          val list = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION).orEmpty()
          list.firstOrNull()?.let { handleTranscript(it, isFinal = false) }
        }

      override fun onSegmentResults(segmentResults: Bundle) =
        withCurrentRecognition(owner, captureId) {
          if (activePttCaptureId == null) return@withCurrentRecognition
          val list = segmentResults.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION).orEmpty()
          list.firstOrNull()?.let { handleTranscript(it, isFinal = true) }
        }

      override fun onEndOfSegmentedSession() =
        withCurrentRecognition(owner, captureId) {
          if (activePttCaptureId == null) return@withCurrentRecognition
          _isListening.value = false
          pttReleaseCompletion?.let {
            it.complete(Unit)
            return@withCurrentRecognition
          }
          schedulePushToTalkRestart(
            delayMs = 180L,
            advanceRung = shouldAdvancePushToTalkRungAfterSegmentedSession(pttRecognitionRung?.candidate ?: return@withCurrentRecognition),
          )
        }
    }

  // A destroyed recognizer can still deliver queued callbacks, including continuous Talk's null PTT id.
  private inline fun withCurrentRecognition(
    owner: SpeechRecognizer,
    captureId: String?,
    action: () -> Unit,
  ) {
    // SDK recognition callbacks and SystemSpeechSpeaker.beforeSpeak both run on Main; keep that ordering.
    synchronized(realtimeCapturePauseLock) {
      if (recognizer !== owner || captureId != activePttCaptureId) return
      action()
    }
  }
}

internal fun requireAcceptedRealtimeOutputCancellation(
  response: String,
  turnId: String?,
): TalkSessionCancelOutputResult {
  val result = Json.decodeFromString<TalkSessionCancelOutputResult>(response)
  check(result.ok) { "talk.session.cancelOutput was not accepted" }
  when (result.status) {
    null,
    "applied",
    "stale",
    "idle",
    -> Unit

    else -> error("unknown talk.session.cancelOutput status")
  }
  check(turnId == null || result.turnId == null || result.turnId == turnId) {
    "talk.session.cancelOutput turnId did not match"
  }
  return result
}

private fun ErrorShape.isUnsupportedSessionLanguageParam(): Boolean =
  code == "INVALID_REQUEST" &&
    message
      .lowercase(Locale.ROOT)
      .contains("invalid talk.session.create params")
