package ai.openclaw.wear

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.AudioPlaybackConfiguration
import android.media.AudioRecordingConfiguration
import android.media.AudioTrack
import android.media.MediaRecorder
import android.os.Handler
import android.os.Looper

internal val wearSpeechAudioAttributes: AudioAttributes =
  AudioAttributes
    .Builder()
    .setUsage(AudioAttributes.USAGE_MEDIA)
    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
    .build()

internal class WearAudioFocusController(
  context: Context,
  private val onFocusLost: () -> Unit,
  private val onPlaybackGainChanged: (() -> Unit)? = null,
) {
  private val audioManager =
    context.applicationContext.getSystemService(Context.AUDIO_SERVICE) as AudioManager
  private val handler = Handler(Looper.getMainLooper())
  private val lock = Any()

  private inner class FocusOwner : AudioManager.OnAudioFocusChangeListener {
    var track: AudioTrack? = null
    val request =
      AudioFocusRequest
        .Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
        .setAudioAttributes(wearSpeechAudioAttributes)
        .apply {
          if (onPlaybackGainChanged == null) {
            setOnAudioFocusChangeListener(this@FocusOwner)
          } else {
            setWillPauseWhenDucked(true)
            setOnAudioFocusChangeListener(this@FocusOwner, handler)
          }
        }.build()

    override fun onAudioFocusChange(change: Int) = onFocusChange(this, change)
  }

  private val modeListener = AudioManager.OnModeChangedListener { endIfCalled() }
  private val playbackCallback =
    object : AudioManager.AudioPlaybackCallback() {
      override fun onPlaybackConfigChanged(configs: MutableList<AudioPlaybackConfiguration>) = endIfCalled()
    }
  private val recordingCallback =
    object : AudioManager.AudioRecordingCallback() {
      override fun onRecordingConfigChanged(configs: MutableList<AudioRecordingConfiguration>) = endIfCalled()
    }

  private var owner: FocusOwner? = null
  private var hasFocus = false
  private var watchingForCalls = false

  @Volatile private var focusChange = AudioManager.AUDIOFOCUS_GAIN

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
      val next = owner ?: FocusOwner()
      if (audioManager.requestAudioFocus(next.request) != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) return false
      owner = next
      hasFocus = true
      focusChange = AudioManager.AUDIOFOCUS_GAIN
      true
    }

  fun setPlaybackTrack(track: AudioTrack?) {
    synchronized(lock) {
      val current = owner ?: return
      current.track = track
      track?.setVolume(playbackGain)
    }
  }

  fun abandon() {
    synchronized(lock) {
      val current = owner ?: return
      owner = null
      hasFocus = false
      focusChange = AudioManager.AUDIOFOCUS_GAIN
      stopWatchingForCalls()
      audioManager.abandonAudioFocusRequest(current.request)
    }
  }

  private fun onFocusChange(
    source: FocusOwner,
    change: Int,
  ) {
    val loss =
      change == AudioManager.AUDIOFOCUS_LOSS ||
        change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT ||
        change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK
    val gainChanged = onPlaybackGainChanged
    if (gainChanged == null) {
      if (!loss) return
      synchronized(lock) {
        if (source !== owner || !hasFocus) return
        hasFocus = false
      }
      onFocusLost()
      return
    }
    if (change == AudioManager.AUDIOFOCUS_LOSS) {
      reportLost(source)
      return
    }
    if (!loss && change != AudioManager.AUDIOFOCUS_GAIN) return
    synchronized(lock) {
      if (source !== owner || !hasFocus) return
      focusChange = change
      source.track?.setVolume(playbackGain)
      if (loss) watchForCalls()
    }
    gainChanged()
    endIfCalled()
  }

  private fun endIfCalled() {
    val interrupted =
      synchronized(lock) {
        if (!hasFocus || focusChange == AudioManager.AUDIOFOCUS_GAIN) return
        owner ?: return
      }
    val call =
      audioManager.mode in telephonyModes ||
        audioManager.activePlaybackConfigurations.any { it.audioAttributes.usage == AudioAttributes.USAGE_NOTIFICATION_RINGTONE } ||
        audioManager.activeRecordingConfigurations.any { it.clientAudioSource == MediaRecorder.AudioSource.VOICE_COMMUNICATION }
    if (call) reportLost(interrupted)
  }

  private fun reportLost(source: FocusOwner) {
    synchronized(lock) {
      if (source !== owner || !hasFocus) return
      hasFocus = false
      onFocusLost()
    }
  }

  private fun watchForCalls() {
    if (watchingForCalls) return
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
