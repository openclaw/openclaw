package ai.openclaw.wear

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.AudioPlaybackConfiguration
import android.media.AudioRecordingConfiguration
import android.media.MediaRecorder
import android.os.Handler
import android.os.Looper

internal val wearSpeechAudioAttributes: AudioAttributes =
  AudioAttributes
    .Builder()
    .setUsage(AudioAttributes.USAGE_MEDIA)
    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
    .build()

/**
 * One owner's transient audio focus for watch speech.
 *
 * Without [onPlaybackGainChanged] every loss ends the owner's speech. With it the owner keeps
 * playing at [playbackGain] while another app holds transient focus (navigation prompt,
 * notification sound) and only a permanent loss or a call reports the focus as lost.
 */
internal class WearAudioFocusController(
  context: Context,
  private val onFocusLost: () -> Unit,
  private val onPlaybackGainChanged: (() -> Unit)? = null,
) {
  private val audioManager =
    context.applicationContext.getSystemService(Context.AUDIO_SERVICE) as AudioManager
  private val handler = Handler(Looper.getMainLooper())
  private val lock = Any()
  private val focusRequest =
    AudioFocusRequest
      .Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
      .setAudioAttributes(wearSpeechAudioAttributes)
      .apply {
        if (onPlaybackGainChanged == null) {
          setOnAudioFocusChangeListener(::onFocusChange)
        } else {
          // The owner lowers its own gain, so it must hear about every duckable loss.
          setWillPauseWhenDucked(true)
          setOnAudioFocusChangeListener(::onFocusChange, handler)
        }
      }.build()
  private val modeListener = AudioManager.OnModeChangedListener { endIfCalled() }
  private val playbackCallback =
    object : AudioManager.AudioPlaybackCallback() {
      override fun onPlaybackConfigChanged(configs: MutableList<AudioPlaybackConfiguration>) = endIfCalled()
    }
  private val recordingCallback =
    object : AudioManager.AudioRecordingCallback() {
      override fun onRecordingConfigChanged(configs: MutableList<AudioRecordingConfiguration>) = endIfCalled()
    }

  private var hasFocus = false

  // The system keeps an interrupted request on its focus stack and hands focus back to it when
  // the interrupting app finishes, so a request stays ours to abandon after a reported loss.
  private var requestPending = false
  private var watchingForCalls = false

  @Volatile private var focusChange = AudioManager.AUDIOFOCUS_GAIN

  /** Volume for the owner's player: full with focus, lowered or silent while another app has it. */
  val playbackGain: Float
    get() =
      when (focusChange) {
        AudioManager.AUDIOFOCUS_GAIN -> 1f
        AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> DUCKED_PLAYBACK_GAIN
        else -> 0f
      }

  fun request(): Boolean =
    synchronized(lock) {
      if (hasFocus) return true
      // Held across the call so a loss delivered right after the grant waits for this state.
      hasFocus =
        audioManager.requestAudioFocus(focusRequest) ==
        AudioManager.AUDIOFOCUS_REQUEST_GRANTED
      // A denied retry leaves an earlier interrupted request in place.
      if (hasFocus) {
        requestPending = true
        focusChange = AudioManager.AUDIOFOCUS_GAIN
      }
      hasFocus
    }

  fun abandon() {
    synchronized(lock) {
      if (!requestPending) return
      stopWatchingForCalls()
      audioManager.abandonAudioFocusRequest(focusRequest)
      requestPending = false
      hasFocus = false
      focusChange = AudioManager.AUDIOFOCUS_GAIN
    }
  }

  private fun onFocusChange(change: Int) {
    val loss =
      change == AudioManager.AUDIOFOCUS_LOSS ||
        change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT ||
        change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK
    val gainChanged = onPlaybackGainChanged
    if (gainChanged == null) {
      if (!loss) return
      synchronized(lock) { hasFocus = false }
      onFocusLost()
      return
    }
    if (change == AudioManager.AUDIOFOCUS_LOSS) {
      reportLost()
      return
    }
    if (!loss && change != AudioManager.AUDIOFOCUS_GAIN) return
    synchronized(lock) {
      if (!hasFocus) return
      focusChange = change
      // Calls take transient focus too. One can show up before or after the loss, so its
      // signals are watched for as long as the request is held.
      if (loss) watchForCalls()
    }
    gainChanged()
    endIfCalled()
  }

  private fun endIfCalled() {
    val interrupted = synchronized(lock) { hasFocus && focusChange != AudioManager.AUDIOFOCUS_GAIN }
    if (!interrupted) return
    // Telephony mode, a ringtone, or another app's voice-communication capture (VoIP). The
    // watch's own Talk capture uses the voice-recognition source and is paused during playback.
    val call =
      audioManager.mode in telephonyModes ||
        audioManager.activePlaybackConfigurations.any { it.audioAttributes.usage == AudioAttributes.USAGE_NOTIFICATION_RINGTONE } ||
        audioManager.activeRecordingConfigurations.any { it.clientAudioSource == MediaRecorder.AudioSource.VOICE_COMMUNICATION }
    if (call) reportLost()
  }

  // Several call signals can follow one focus loss; the owner hears about it once.
  private fun reportLost() {
    synchronized(lock) {
      if (!hasFocus) return
      hasFocus = false
    }
    onFocusLost()
  }

  private fun watchForCalls() {
    if (watchingForCalls) return
    // Set first: abandon() unregisters each listener independently if a later registration throws.
    watchingForCalls = true
    audioManager.addOnModeChangedListener({ command -> handler.post(command) }, modeListener)
    audioManager.registerAudioPlaybackCallback(playbackCallback, handler)
    audioManager.registerAudioRecordingCallback(recordingCallback, handler)
  }

  private fun stopWatchingForCalls() {
    if (!watchingForCalls) return
    watchingForCalls = false
    runCatching { audioManager.removeOnModeChangedListener(modeListener) }
    runCatching { audioManager.unregisterAudioPlaybackCallback(playbackCallback) }
    runCatching { audioManager.unregisterAudioRecordingCallback(recordingCallback) }
  }

  private companion object {
    const val DUCKED_PLAYBACK_GAIN = 0.2f
    val telephonyModes = setOf(AudioManager.MODE_RINGTONE, AudioManager.MODE_IN_CALL, AudioManager.MODE_CALL_SCREENING)
  }
}
