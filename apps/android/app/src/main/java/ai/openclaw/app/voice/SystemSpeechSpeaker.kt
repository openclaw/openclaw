package ai.openclaw.app.voice

import android.content.Context
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.text.BreakIterator
import java.util.Locale
import java.util.UUID
import java.util.concurrent.atomic.AtomicInteger

/** Speaks text with the on-device engine when the gateway cannot render audio. */
internal interface LocalSpeechSpeaking {
  suspend fun speak(text: String)

  fun stop()
}

/** Most that speech without word positions repeats after a pause, roughly 20 seconds. */
internal const val UNTIMED_SPEECH_MAX_LENGTH = 300

/** Shortens an utterance to whole sentences where possible, so the extra breaks fall on natural pauses. */
private fun untimedSpeechEnd(
  text: String,
  start: Int,
  end: Int,
): Int {
  if (end - start <= UNTIMED_SPEECH_MAX_LENGTH) return end
  val sentences = BreakIterator.getSentenceInstance().apply { setText(text.substring(start, end)) }
  val sentenceEnd = sentences.preceding(UNTIMED_SPEECH_MAX_LENGTH + 1)
  if (sentenceEnd > 0) return start + sentenceEnd
  return wordEnd(text, start, start + UNTIMED_SPEECH_MAX_LENGTH)
}

/** Moves a cut inside [text] back to the last whitespace, and never splits a surrogate pair. */
private fun wordEnd(
  text: String,
  start: Int,
  limit: Int,
): Int {
  val end = if (text[limit - 1].isHighSurrogate() && text[limit].isLowSurrogate()) limit - 1 else limit
  return (end - 1 downTo start).firstOrNull { text[it].isWhitespace() }?.let { it + 1 } ?: end
}

/** Owns initialization and one cancellable, ordered local speech request for Chat or Talk. */
internal class SystemSpeechSpeaker(
  private val context: Context,
  private val pauses: StateFlow<Boolean>? = null,
) : LocalSpeechSpeaking {
  private val paused = pauses ?: MutableStateFlow(false)
  private val lock = Any()
  private var engine: TextToSpeech? = null
  private var ready: CompletableDeferred<Int>? = null
  private var active: Job? = null

  override suspend fun speak(text: String) {
    speak(text, locale = null, speechRate = null, beforeSpeak = {})
  }

  suspend fun speak(
    text: String,
    locale: Locale?,
    speechRate: Float?,
    beforeSpeak: () -> Unit,
  ) = coroutineScope {
    val request = coroutineContext.job
    try {
      synchronized(lock) {
        request.ensureActive()
        val previous = active
        active = request
        previous?.cancel()
        engine?.stop()
      }
      val speechEngine = ensureEngine(request)
      var start = 0
      var reportsWords = false
      while (start < text.length) {
        paused.first { !it }
        // Android caps each utterance in UTF-16 units. Keep every character, including
        // boundary whitespace, and never split a surrogate pair or flush an unfinished chunk.
        var end = start + minOf(TextToSpeech.getMaxSpeechInputLength(), text.length - start)
        if (end < text.length) end = wordEnd(text, start, end)
        // Engines may omit word positions. Until one arrives, a pause can only go back to the start of the utterance.
        if (pauses != null && !reportsWords) end = untimedSpeechEnd(text, start, end)
        val utteranceId = UUID.randomUUID().toString()
        val wordStart = AtomicInteger(-1)
        val finished = CompletableDeferred<Int>()
        try {
          withContext(Dispatchers.Main.immediate) {
            synchronized(lock) {
              request.ensureActive()
              if (start == 0) {
                // Chat retains the engine's defaults; Talk supplies its validated directive.
                locale?.let {
                  val result = speechEngine.setLanguage(it)
                  check(result != TextToSpeech.LANG_MISSING_DATA && result != TextToSpeech.LANG_NOT_SUPPORTED) {
                    "Language unavailable on this device"
                  }
                }
                speechRate?.let { speechEngine.setSpeechRate(it) }
                speechEngine.setAudioAttributes(speechPlaybackAttributes())
                beforeSpeak()
                request.ensureActive()
              }
              speechEngine.setOnUtteranceProgressListener(
                object : UtteranceProgressListener() {
                  override fun onStart(id: String?) = Unit

                  override fun onRangeStart(
                    id: String?,
                    rangeStart: Int,
                    rangeEnd: Int,
                    frame: Int,
                  ) {
                    if (id == utteranceId) wordStart.set(start + rangeStart)
                  }

                  override fun onDone(id: String?) {
                    if (id == utteranceId) finished.complete(end)
                  }

                  @Suppress("OVERRIDE_DEPRECATION")
                  @Deprecated("Deprecated in Java")
                  override fun onError(id: String?) {
                    onError(id, TextToSpeech.ERROR_SYNTHESIS)
                  }

                  override fun onError(
                    id: String?,
                    errorCode: Int,
                  ) {
                    if (id == utteranceId) finished.completeExceptionally(IllegalStateException("TextToSpeech playback failed ($errorCode)"))
                  }

                  override fun onStop(
                    id: String?,
                    interrupted: Boolean,
                  ) {
                    if (id == utteranceId) finished.cancel()
                  }
                },
              )
              check(speechEngine.speak(text.substring(start, end), TextToSpeech.QUEUE_FLUSH, null, utteranceId) == TextToSpeech.SUCCESS) {
                "TextToSpeech start failed"
              }
            }
          }
          val pausing =
            launch {
              paused.first { it }
              synchronized(lock) {
                if (active === request && finished.complete(maxOf(start, wordStart.get()))) speechEngine.stop()
              }
            }
          start = finished.await()
          pausing.cancel()
          reportsWords = wordStart.get() >= 0
        } finally {
          finished.cancel()
        }
      }
    } finally {
      synchronized(lock) {
        // A canceled request's callbacks/finally must not stop its replacement.
        if (active === request) {
          active = null
          engine?.stop()
        }
      }
    }
  }

  override fun stop() {
    synchronized(lock) {
      val request = active
      active = null
      request?.cancel()
      engine?.stop()
    }
  }

  fun shutdown() {
    synchronized(lock) {
      val request = active
      val pending = ready
      val retired = engine
      active = null
      ready = null
      engine = null
      request?.cancel()
      pending?.cancel()
      retired?.stop()
      retired?.shutdown()
    }
  }

  private suspend fun ensureEngine(request: Job): TextToSpeech =
    withContext(Dispatchers.Main.immediate) {
      val pending =
        synchronized(lock) {
          request.ensureActive()
          ready ?: CompletableDeferred<Int>().also { initialization ->
            ready = initialization
            try {
              // Allocate and publish without suspension. A late callback only completes its
              // own initialization; it cannot republish an engine retired by shutdown.
              engine = TextToSpeech(context) { initialization.complete(it) }
            } catch (err: Throwable) {
              ready = null
              initialization.completeExceptionally(err)
              throw err
            }
          }
        }
      val result = pending.await()
      synchronized(lock) {
        request.ensureActive()
        if (result != TextToSpeech.SUCCESS) {
          val failed = engine
          engine = null
          ready = null
          failed?.shutdown()
          error("TextToSpeech init failed ($result)")
        }
        checkNotNull(engine)
      }
    }
}
