package ai.openclaw.app.voice

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import android.media.MediaPlayer
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.dropWhile
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder

internal fun speechPlaybackAttributes(): AudioAttributes = playbackAttributes(AudioAttributes.CONTENT_TYPE_SPEECH)

/** Android lowers players automatically for navigation prompts and alerts, except [AudioAttributes.CONTENT_TYPE_SPEECH]. */
internal fun playbackAttributes(contentType: Int): AudioAttributes =
  AudioAttributes
    .Builder()
    .setUsage(AudioAttributes.USAGE_MEDIA)
    .setContentType(contentType)
    .build()

internal fun speechAudioFocusRequest(
  onPaused: (Boolean) -> Unit,
  onLost: () -> Unit,
): AudioFocusRequest =
  AudioFocusRequest
    .Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
    .setAudioAttributes(speechPlaybackAttributes())
    .setOnAudioFocusChangeListener { change ->
      when (change) {
        AudioManager.AUDIOFOCUS_LOSS -> onLost()
        AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> onPaused(true)
        AudioManager.AUDIOFOCUS_GAIN -> onPaused(false)
      }
    }.build()

internal fun requestSpeechAudioFocus(
  context: Context,
  onPaused: (Boolean) -> Unit,
  onLost: () -> Unit,
): (() -> Unit)? {
  val audioManager = context.getSystemService(AudioManager::class.java)
  val request = speechAudioFocusRequest(onPaused, onLost)
  val noisyReceiver =
    object : BroadcastReceiver() {
      override fun onReceive(
        context: Context,
        intent: Intent,
      ) = onLost()
    }
  val release: () -> Unit = {
    context.unregisterReceiver(noisyReceiver)
    audioManager.abandonAudioFocusRequest(request)
  }
  ContextCompat.registerReceiver(
    context,
    noisyReceiver,
    IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY),
    ContextCompat.RECEIVER_NOT_EXPORTED,
  )
  if (audioManager.requestAudioFocus(request) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED) return release
  release()
  return null
}

internal interface TalkAudioPlaying {
  /** Plays one assistant reply, replacing any active playback. */
  suspend fun play(audio: TalkSpeakAudio)

  /** Cancels any active assistant reply playback. */
  fun stop()
}

/** Android playback adapter for remote talk.speak audio payloads. */
internal class TalkAudioPlayer(
  private val context: Context,
  private val attributes: AudioAttributes = speechPlaybackAttributes(),
  private val paused: StateFlow<Boolean> = MutableStateFlow(false),
) : TalkAudioPlaying {
  private val lock = Any()
  private var active: (() -> Unit)? = null

  override suspend fun play(audio: TalkSpeakAudio) {
    when (val mode = resolvePlaybackMode(audio.outputFormat, audio.mimeType, audio.fileExtension)) {
      is TalkPlaybackMode.Pcm -> playPcm(audio.bytes, mode)
      is TalkPlaybackMode.Compressed -> playCompressed(audio.bytes, mode.fileExtension)
    }
  }

  override fun stop() {
    synchronized(lock) {
      active?.invoke()
      active = null
    }
  }

  companion object {
    internal fun resolvePlaybackMode(
      outputFormat: String?,
      mimeType: String?,
      fileExtension: String?,
    ): TalkPlaybackMode {
      val normalizedOutputFormat = outputFormat?.trim()?.lowercase()
      rawPlaybackMode(normalizedOutputFormat)?.let { return it }
      val normalizedMimeType = mimeType?.trim()?.lowercase()
      val extension =
        normalizeExtension(
          fileExtension ?: inferExtension(outputFormat = normalizedOutputFormat, mimeType = normalizedMimeType),
        )
      if (extension != null) {
        return TalkPlaybackMode.Compressed(fileExtension = extension)
      }
      throw IllegalStateException("Unsupported talk audio format")
    }

    private fun rawPlaybackMode(outputFormat: String?): TalkPlaybackMode.Pcm? =
      when (outputFormat) {
        "ulaw_8000" -> TalkPlaybackMode.Pcm(8_000, G711Law.MuLaw)
        "alaw_8000" -> TalkPlaybackMode.Pcm(8_000, G711Law.ALaw)
        "pcm_8000" -> TalkPlaybackMode.Pcm(8_000)
        "pcm_16000" -> TalkPlaybackMode.Pcm(16_000)
        "pcm_22050" -> TalkPlaybackMode.Pcm(22_050)
        "pcm_24000" -> TalkPlaybackMode.Pcm(24_000)
        "pcm_32000" -> TalkPlaybackMode.Pcm(32_000)
        "pcm_44100" -> TalkPlaybackMode.Pcm(44_100)
        "pcm_48000" -> TalkPlaybackMode.Pcm(48_000)
        else -> null
      }

    private fun inferExtension(
      outputFormat: String?,
      mimeType: String?,
    ): String? =
      when {
        outputFormat == "mp3" || outputFormat?.startsWith("mp3_") == true || mimeType == "audio/mpeg" -> ".mp3"
        outputFormat == "opus" || outputFormat?.startsWith("opus_") == true || mimeType == "audio/ogg" -> ".ogg"
        outputFormat?.endsWith("-wav") == true || mimeType == "audio/wav" -> ".wav"
        outputFormat?.endsWith("-webm") == true || mimeType == "audio/webm" -> ".webm"
        else -> null
      }

    private fun normalizeExtension(value: String?): String? {
      val trimmed = value?.trim()?.lowercase().orEmpty()
      if (trimmed.isEmpty()) return null
      return if (trimmed.startsWith(".")) trimmed else ".$trimmed"
    }
  }

  private suspend fun playPcm(
    audio: ByteArray,
    mode: TalkPlaybackMode.Pcm,
  ) {
    withContext(Dispatchers.IO) {
      val bytes = mode.law?.decode(audio) ?: audio
      val sampleRate = mode.sampleRate
      val minBufferSize =
        AudioTrack.getMinBufferSize(
          sampleRate,
          AudioFormat.CHANNEL_OUT_MONO,
          AudioFormat.ENCODING_PCM_16BIT,
        )
      if (minBufferSize <= 0) {
        throw IllegalStateException("AudioTrack buffer unavailable")
      }
      val track =
        AudioTrack
          .Builder()
          .setAudioAttributes(attributes)
          .setAudioFormat(
            AudioFormat
              .Builder()
              .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
              .setSampleRate(sampleRate)
              .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
              .build(),
          ).setTransferMode(AudioTrack.MODE_STATIC)
          .setBufferSizeInBytes(maxOf(minBufferSize, bytes.size))
          .build()
      val finished = CompletableDeferred<Unit>()
      val playback: () -> Unit = {
        finished.completeExceptionally(CancellationException("assistant speech cancelled"))
        runCatching { track.pause() }
        runCatching { track.flush() }
        runCatching { track.stop() }
      }
      register(playback)
      try {
        val written = track.write(bytes, 0, bytes.size)
        if (written != bytes.size) {
          throw IllegalStateException("AudioTrack write failed")
        }
        val totalFrames = bytes.size / 2
        while (!finished.isCompleted && track.playbackHeadPosition < totalFrames) {
          if (paused.value) {
            if (track.playState == AudioTrack.PLAYSTATE_PLAYING) track.pause()
          } else if (track.playState != AudioTrack.PLAYSTATE_PLAYING) {
            track.play()
          }
          delay(20)
        }
        finished.complete(Unit)
        finished.await()
      } finally {
        clear(playback)
        runCatching { track.pause() }
        runCatching { track.flush() }
        runCatching { track.stop() }
        track.release()
      }
    }
  }

  private suspend fun playCompressed(
    bytes: ByteArray,
    fileExtension: String,
  ) {
    // MediaPlayer needs a seekable data source for several compressed formats,
    // so cache the response bytes briefly instead of streaming from memory.
    // Own resources immediately: cancellation can discard a dispatcher result after allocation.
    var tempFile: File? = null
    try {
      val audioFile =
        withContext(Dispatchers.IO) {
          File.createTempFile("talk-audio-", fileExtension, context.cacheDir).also { created ->
            tempFile = created
            created.writeBytes(bytes)
          }
        }
      val finished = CompletableDeferred<Unit>()
      var mediaPlayer: MediaPlayer? = null
      try {
        val player =
          withContext(Dispatchers.Main) {
            MediaPlayer().also { mediaPlayer = it }.apply {
              setAudioAttributes(attributes)
              setDataSource(audioFile.absolutePath)
              setOnCompletionListener {
                finished.complete(Unit)
              }
              setOnErrorListener { _, what, extra ->
                finished.completeExceptionally(IllegalStateException("MediaPlayer error ($what/$extra)"))
                true
              }
              prepare()
            }
          }
        val playback: () -> Unit = {
          finished.completeExceptionally(CancellationException("assistant speech cancelled"))
          runCatching { player.stop() }
        }
        register(playback)
        try {
          coroutineScope {
            val playing =
              launch(Dispatchers.Main) {
                paused.dropWhile { it }.collect { if (it) player.pause() else player.start() }
              }
            finished.await()
            playing.cancel()
          }
        } finally {
          clear(playback)
        }
      } finally {
        withContext(NonCancellable + Dispatchers.Main) {
          mediaPlayer?.let { player ->
            runCatching { player.stop() }
            player.release()
          }
        }
      }
    } finally {
      withContext(NonCancellable + Dispatchers.IO) {
        tempFile?.delete()
      }
    }
  }

  private fun register(playback: () -> Unit) {
    synchronized(lock) {
      active?.invoke()
      active = playback
    }
  }

  private fun clear(playback: () -> Unit) {
    synchronized(lock) {
      if (active === playback) {
        active = null
      }
    }
  }
}

internal sealed interface TalkPlaybackMode {
  /** Raw mono audio rendered as signed 16-bit PCM on AudioTrack. */
  data class Pcm(
    val sampleRate: Int,
    val law: G711Law? = null,
  ) : TalkPlaybackMode

  /** Compressed audio that Android decodes through MediaPlayer. */
  data class Compressed(
    val fileExtension: String,
  ) : TalkPlaybackMode
}

internal enum class G711Law {
  MuLaw,
  ALaw,
  ;

  fun decode(encoded: ByteArray): ByteArray {
    val pcm = ByteBuffer.allocate(encoded.size * Short.SIZE_BYTES).order(ByteOrder.LITTLE_ENDIAN)
    for (byte in encoded) {
      val value = (byte.toInt() and 0xff) xor if (this == MuLaw) 0xff else 0x55
      val exponent = (value shr 4) and 7
      val mantissa = value and 15
      val sample =
        when (this) {
          MuLaw -> {
            val magnitude = (((mantissa shl 3) + 132) shl exponent) - 132
            if ((value and 0x80) != 0) -magnitude else magnitude
          }

          ALaw -> {
            val magnitude = if (exponent == 0) (mantissa shl 4) + 8 else ((mantissa shl 4) + 0x108) shl (exponent - 1)
            if ((value and 0x80) != 0) magnitude else -magnitude
          }
        }
      pcm.putShort(sample.toShort())
    }
    return pcm.array()
  }
}
