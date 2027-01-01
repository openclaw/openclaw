package ai.openclaw.app.ui.chat

import ai.openclaw.app.voice.AndroidAudioInputSession
import ai.openclaw.app.voice.DictationPacks
import ai.openclaw.app.voice.TinyAsrSession
import ai.openclaw.app.voice.TinyAsrTranscript
import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.speech.SpeechRecognizer
import android.util.Log
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.concurrent.thread

internal class OnDeviceDictationRecognizer(
  context: Context,
  private val packs: DictationPacks,
  private val system: ChatDictationRecognizer = AndroidChatDictationRecognizer(context),
  private val preferredInputDevice: () -> String? = { null },
) : ChatDictationRecognizer {
  private val appContext = context.applicationContext
  private var active: TinyAsrDictation? = null

  override val isAvailable: Boolean
    get() = system.isAvailable || packs.readyFiles() != null

  override fun start(onEvent: (ChatDictationRecognitionEvent) -> Unit) {
    cancel()
    val files = packs.readyFiles() ?: return system.start(onEvent)
    active =
      TinyAsrDictation(
        context = appContext,
        files = files,
        preferredInputDevice = preferredInputDevice(),
        onEvent = onEvent,
        onUnavailable = {
          active = null
          if (system.isAvailable) system.start(onEvent) else onEvent(ChatDictationRecognitionEvent.Error(SpeechRecognizer.ERROR_CLIENT))
        },
      )
  }

  override fun finish() = active?.finish() ?: system.finish()

  override fun cancel() {
    active?.cancel()
    active = null
    system.cancel()
  }

  override fun destroy() {
    cancel()
    system.destroy()
  }
}

private const val SAMPLES_PER_MS = 16
private const val SAMPLE_RATE = SAMPLES_PER_MS * 1000
private const val READ_BYTES = SAMPLE_RATE / 5

private class TinyAsrDictation(
  private val context: Context,
  private val files: DictationPacks.Files,
  private val preferredInputDevice: String?,
  private val onEvent: (ChatDictationRecognitionEvent) -> Unit,
  private val onUnavailable: () -> Unit,
) {
  private val handler = Handler(Looper.getMainLooper())
  private val audioManager = context.getSystemService(AudioManager::class.java)

  @Volatile private var input: AndroidAudioInputSession? = null

  @Volatile private var cancelled = false

  @Volatile private var interrupted = false

  @Volatile private var startedAt = 0L

  @Volatile private var lastSample = Long.MAX_VALUE

  private val focus =
    AudioFocusRequest
      .Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE)
      .setAudioAttributes(
        AudioAttributes
          .Builder()
          .setUsage(AudioAttributes.USAGE_ASSISTANT)
          .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
          .build(),
      ).setOnAudioFocusChangeListener({ change ->
        if (change == AudioManager.AUDIOFOCUS_LOSS || change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) interrupted = true
      }, handler)
      .build()

  init {
    thread(name = "TinyAsrDictation", block = ::run)
  }

  fun finish() {
    lastSample = (SystemClock.elapsedRealtime() - startedAt) * SAMPLES_PER_MS
  }

  fun cancel() {
    cancelled = true
    input?.close()
  }

  private fun run() {
    var listening = false
    try {
      check(audioManager.requestAudioFocus(focus) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED) { "Audio focus unavailable" }
      val audio =
        AndroidAudioInputSession.open(
          context = context,
          sampleRateHz = SAMPLE_RATE,
          frameBytes = SAMPLE_RATE * 2,
          preferredDeviceKey = preferredInputDevice,
          isCurrent = { !cancelled },
        )
      input = audio
      audio.startRecording()
      startedAt = SystemClock.elapsedRealtime()
      TinyAsrSession(files).use { session ->
        listening = true
        emit(ChatDictationRecognitionEvent.Ready)
        transcribe(audio, session)
      }
    } catch (error: Throwable) {
      if (!cancelled) Log.w("Dictation", "On-device dictation stopped: ${error.javaClass.simpleName}")
      input?.close()
      when {
        !listening -> post(onUnavailable)
        interrupted -> emit(ChatDictationRecognitionEvent.Interrupted)
        else -> emit(ChatDictationRecognitionEvent.Failed)
      }
    } finally {
      input?.close()
      audioManager.abandonAudioFocusRequest(focus)
    }
  }

  private fun transcribe(
    audio: AndroidAudioInputSession,
    session: TinyAsrSession,
  ) {
    val transcript = TinyAsrTranscript()
    val bytes = ByteArray(READ_BYTES)
    var heard = 0L
    while (heard < lastSample && !transcript.speechEnded(heard.toDouble() / SAMPLE_RATE)) {
      if (cancelled) return
      if (interrupted || audio.silenced) return emit(ChatDictationRecognitionEvent.Interrupted)
      val samples = ByteBuffer.wrap(bytes, 0, audio.read(bytes)).order(ByteOrder.nativeOrder()).asShortBuffer()
      heard += samples.remaining()
      val shown = transcript.text
      transcript.apply(session.push(FloatArray(samples.remaining()) { samples[it] / 32768f }))
      if (transcript.text != shown) emit(ChatDictationRecognitionEvent.PartialTranscript(transcript.text))
    }
    audio.close()
    emit(ChatDictationRecognitionEvent.EndOfSpeech)
    transcript.apply(session.finish())
    emit(
      if (transcript.text.isEmpty()) {
        ChatDictationRecognitionEvent.Error(SpeechRecognizer.ERROR_NO_MATCH)
      } else {
        ChatDictationRecognitionEvent.Transcript(transcript.text)
      },
    )
  }

  private fun emit(event: ChatDictationRecognitionEvent) = post { onEvent(event) }

  private fun post(callback: () -> Unit) {
    handler.post { if (!cancelled) callback() }
  }
}
