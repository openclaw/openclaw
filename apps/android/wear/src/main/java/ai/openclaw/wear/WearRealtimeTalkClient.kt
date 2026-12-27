package ai.openclaw.wear

import ai.openclaw.wear.shared.WearProtocol
import ai.openclaw.wear.shared.WearProxyCapability
import ai.openclaw.wear.shared.WearRealtimeAudioFrameType
import ai.openclaw.wear.shared.WearRealtimeAudioFraming
import ai.openclaw.wear.shared.WearRealtimeTalkSnapshot
import ai.openclaw.wear.shared.WearRealtimeTalkStatus
import android.annotation.SuppressLint
import android.content.Context
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.os.SystemClock
import com.google.android.gms.common.api.ApiException
import com.google.android.gms.wearable.ChannelClient
import com.google.android.gms.wearable.Wearable
import com.google.android.gms.wearable.WearableStatusCodes
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.yield
import java.io.InputStream
import java.io.OutputStream
import java.util.Locale
import kotlin.math.ceil
import kotlin.math.sqrt

internal enum class WearTalkAudioFailure { AUDIO, INTERRUPTED }

internal class WearRealtimeTalkClient(
  context: Context,
  private val repository: WearGatewayRepository,
) {
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
  private val channelClient = Wearable.getChannelClient(context.applicationContext)
  private val lifecycleLock = Mutex()
  private val channelLock = Mutex()
  private val audioLock = Any()
  private val audioFocus =
    WearAudioFocusController(
      context,
      onFocusLost = {
        activeAttempt?.let { attempt ->
          attempt.interrupted = true
          scope.launch { handleChannelFailure(attempt) }
        }
      },
      onPlaybackGainChanged = ::onPlaybackGainChanged,
    )
  private val _isCapturing = MutableStateFlow(false)
  val isCapturing: StateFlow<Boolean> = _isCapturing
  private val _isPlaying = MutableStateFlow(false)
  val isPlaying: StateFlow<Boolean> = _isPlaying
  private val _mouthLevel = MutableStateFlow(0f)
  val mouthLevel: StateFlow<Float> = _mouthLevel
  private val _channelFailure = MutableStateFlow<WearTalkAudioFailure?>(null)
  val channelFailure: StateFlow<WearTalkAudioFailure?> = _channelFailure

  @Volatile private var activeAttempt: ActiveAttempt? = null

  @Volatile private var audioRecord: AudioRecord? = null
  private var captureJob: Job? = null
  private var readJob: Job? = null
  private var playbackIdleJob: Job? = null
  private var mouthJob: Job? = null
  private var mouthFrames: Channel<Float>? = null
  private val mouthLevelAccumulator = Pcm16MouthLevelAccumulator()
  private var audioTrack: AudioTrack? = null
  private var playbackEndsAtMillis = 0L

  internal data class ChannelResources(
    val channel: ChannelClient.Channel,
    val input: InputStream,
    val output: OutputStream,
  )

  internal data class ActiveAttempt(
    val nodeId: String,
    val attemptId: String,
    val resources: ChannelResources,
  ) {
    @Volatile var interrupted = false
  }

  suspend fun start(
    session: WearSession,
    attemptId: String,
    capabilities: Set<WearProxyCapability>,
    canActivate: () -> Boolean,
    onFailure: (Throwable) -> Unit,
  ): WearRealtimeTalkSnapshot? =
    lifecycleLock.withLock {
      val nodeId = session.phoneNodeId
      val attemptScopedAudio = WearProxyCapability.AttemptScopedRealtimeAudio in capabilities
      var resources: ChannelResources? = null
      var activatedAttempt: ActiveAttempt? = null
      try {
        resources = openChannel(nodeId, attemptId, attemptScopedAudio)
        val language =
          Locale
            .getDefault()
            .language
            .lowercase(Locale.ROOT)
            .takeIf { value -> value.length == ISO_639_1_LANGUAGE_LENGTH }
        val snapshot =
          repository.startRealtimeTalk(
            session = session,
            attemptId = attemptId,
            language = language,
            capabilities = capabilities,
          )
        val attempt =
          ActiveAttempt(
            nodeId = nodeId,
            attemptId = attemptId,
            resources = checkNotNull(resources),
          )
        // A completed startup callback is not authority to capture after cancellation.
        currentCoroutineContext().ensureActive()
        check(snapshot.active && snapshot.status != WearRealtimeTalkStatus.ERROR && snapshot.attemptId == attemptId && canActivate())
        activate(attempt)
        activatedAttempt = attempt
        resources = null
        startReader(attempt)
        startCapture(attempt)
        snapshot
      } catch (err: Throwable) {
        closeChannel(resources)
        // A failed start owes Voice the same audio error a failed restart publishes.
        // Cancellation cannot reach here: nothing suspends between activate and return.
        activatedAttempt?.let { closeLocal(it, failure = WearTalkAudioFailure.AUDIO) }
        try {
          if (err is CancellationException) throw err
          onFailure(err)
          null
        } finally {
          if (resources != null || activatedAttempt != null) {
            withContext(NonCancellable) { runCatching { repository.stopRealtimeTalk(nodeId, attemptId) } }
          }
        }
      }
    }

  suspend fun stop(): WearRealtimeTalkSnapshot =
    lifecycleLock.withLock {
      val attempt = activeAttempt
      // Stop Watch-owned audio before waiting for the phone. A slow or lost
      // Stop response must never keep the microphone or speaker alive.
      if (attempt == null || !closeLocal(attempt)) {
        WearRealtimeTalkSnapshot()
      } else {
        repository.stopRealtimeTalk(attempt.nodeId, attempt.attemptId)
      }
    }

  fun shutdown() {
    closeLocal()
    scope.cancel()
  }

  fun disconnectLocal() {
    closeLocal()
  }

  private suspend fun openChannel(
    nodeId: String,
    attemptId: String,
    attemptScopedAudio: Boolean,
  ): ChannelResources {
    var lastError: Throwable? = null
    repeat(CHANNEL_OPEN_ATTEMPTS) { attempt ->
      var opened: ChannelClient.Channel? = null
      var input: InputStream? = null
      var output: OutputStream? = null
      try {
        opened =
          channelClient
            .openChannel(nodeId, wearRealtimeAudioChannelPath(attemptId, attemptScopedAudio))
            .awaitWearTask()
        input = channelClient.getInputStream(opened).awaitWearTask()
        output = channelClient.getOutputStream(opened).awaitWearTask()
        return ChannelResources(opened, input, output)
      } catch (err: Throwable) {
        withContext(NonCancellable) {
          input.closeQuietly()
          output.closeQuietly()
          opened?.let { channel -> runCatching { channelClient.close(channel).awaitWearTask() } }
        }
        if (err is CancellationException) currentCoroutineContext().ensureActive()
        lastError = err
        if (attempt + 1 < CHANNEL_OPEN_ATTEMPTS) delay(CHANNEL_RETRY_DELAY_MILLIS)
      }
    }
    val code =
      when ((lastError as? ApiException)?.statusCode) {
        WearableStatusCodes.TARGET_NODE_NOT_CONNECTED, WearableStatusCodes.INVALID_TARGET_NODE -> "phone_unavailable"
        else -> "channel_open_failed"
      }
    throw WearProxyException(code, "Unable to open Watch audio channel")
  }

  private fun startReader(attempt: ActiveAttempt) {
    val reader =
      scope.launch(start = CoroutineStart.LAZY) {
        try {
          while (isCurrent(attempt)) {
            val frame = WearRealtimeAudioFraming.read(attempt.resources.input) ?: break
            if (!isCurrent(attempt)) break
            when (frame.type) {
              WearRealtimeAudioFrameType.OUTPUT_PCM -> writeOutput(attempt, frame.payload)
              WearRealtimeAudioFrameType.CLEAR_OUTPUT -> clearOutput(attempt)
              WearRealtimeAudioFrameType.INPUT_PCM -> error("Phone sent an invalid Watch audio frame")
            }
          }
          handleChannelFailure(attempt)
        } catch (err: Throwable) {
          if (err is CancellationException) throw err
          handleChannelFailure(attempt)
        }
      }
    val installed =
      synchronized(audioLock) {
        if (!isCurrent(attempt)) {
          false
        } else {
          readJob?.cancel()
          readJob = reader
          true
        }
      }
    if (installed) reader.start() else reader.cancel()
  }

  @SuppressLint("MissingPermission")
  private fun startCapture(attempt: ActiveAttempt) {
    synchronized(audioLock) { startCaptureLocked(attempt) }
  }

  @SuppressLint("MissingPermission")
  private fun startCaptureLocked(attempt: ActiveAttempt) {
    if (_isCapturing.value || _isPlaying.value || !isCurrent(attempt)) return
    val frameBytes =
      WearProtocol.REALTIME_AUDIO_SAMPLE_RATE_HZ * PCM_16_BYTES *
        WearProtocol.REALTIME_AUDIO_FRAME_MILLIS / 1_000
    val minimumBuffer =
      AudioRecord.getMinBufferSize(
        WearProtocol.REALTIME_AUDIO_SAMPLE_RATE_HZ,
        AudioFormat.CHANNEL_IN_MONO,
        AudioFormat.ENCODING_PCM_16BIT,
      )
    require(minimumBuffer > 0)
    val recorder =
      AudioRecord
        .Builder()
        .setAudioSource(MediaRecorder.AudioSource.VOICE_RECOGNITION)
        .setAudioFormat(audioFormat(AudioFormat.CHANNEL_IN_MONO))
        .setBufferSizeInBytes(maxOf(minimumBuffer * 2, frameBytes * 4))
        .build()
    audioRecord = recorder
    check(recorder.state == AudioRecord.STATE_INITIALIZED)
    recorder.startRecording()
    // Native start failure can return normally while the recorder remains stopped.
    check(recorder.recordingState == AudioRecord.RECORDSTATE_RECORDING)
    _isCapturing.value = true
    captureJob =
      scope.launch {
        val buffer = ByteArray(frameBytes)
        try {
          while (
            currentCoroutineContext().isActive &&
            _isCapturing.value &&
            audioRecord === recorder &&
            isCurrent(attempt)
          ) {
            val read = recorder.read(buffer, 0, buffer.size)
            val evenBytes = read - (read and 1)
            if (!_isCapturing.value || audioRecord !== recorder) break
            check(read >= 0) { "Watch microphone read failed: $read" }
            if (evenBytes == 0) {
              yield()
              continue
            }
            val payload = buffer.copyOf(evenBytes)
            channelLock.withLock {
              if (isCurrent(attempt)) {
                withContext(Dispatchers.IO) {
                  WearRealtimeAudioFraming.write(attempt.resources.output, WearRealtimeAudioFrameType.INPUT_PCM, payload)
                }
              }
            }
          }
        } catch (err: Throwable) {
          if (err is CancellationException) throw err
          handleChannelFailure(attempt)
        } finally {
          synchronized(audioLock) {
            // pauseCaptureLocked may already have taken and released this recorder.
            if (audioRecord === recorder) {
              audioRecord = null
              runCatching { recorder.stop() }
              runCatching { recorder.release() }
            }
          }
        }
      }
  }

  private fun writeOutput(
    attempt: ActiveAttempt,
    bytes: ByteArray,
  ) {
    synchronized(audioLock) {
      if (!isCurrent(attempt)) return
      if (!_isPlaying.value) {
        pauseCaptureLocked()
        check(audioFocus.request())
      }
      val mouthLevels = mouthLevelAccumulator.append(bytes)
      val track =
        audioTrack ?: createAudioTrack(bytes.size).also {
          audioTrack = it
          audioFocus.setPlaybackTrack(it)
        }
      var written = 0
      while (written < bytes.size) {
        val count = track.write(bytes, written, bytes.size - written)
        if (count <= 0) break
        written += count
      }
      check(written == bytes.size)
      if (track.playState != AudioTrack.PLAYSTATE_PLAYING) track.play()
      _isPlaying.value = true
      if (mouthLevels.isNotEmpty()) {
        val timeline = mouthTimelineLocked()
        mouthLevels.forEach { level -> timeline.trySend(level) }
      }
      val durationMillis =
        ((written / PCM_16_BYTES.toDouble()) / WearProtocol.REALTIME_AUDIO_SAMPLE_RATE_HZ * 1_000.0)
          .toLong()
          .coerceAtLeast(1L)
      playbackEndsAtMillis = maxOf(SystemClock.elapsedRealtime(), playbackEndsAtMillis) + durationMillis
      schedulePlaybackIdle(attempt)
    }
  }

  private fun mouthTimelineLocked(): Channel<Float> {
    mouthFrames?.let { return it }
    val frames =
      Channel<Float>(
        capacity = MOUTH_QUEUE_CAPACITY,
        onBufferOverflow = BufferOverflow.DROP_OLDEST,
      )
    mouthFrames = frames
    mouthJob =
      scope.launch {
        try {
          for (level in frames) {
            synchronized(audioLock) {
              if (mouthFrames === frames) _mouthLevel.value = level
            }
            delay(MOUTH_FRAME_MILLIS.toLong())
          }
        } finally {
          synchronized(audioLock) {
            if (mouthFrames === frames) _mouthLevel.value = 0f
          }
        }
      }
    return frames
  }

  private fun createAudioTrack(frameBytes: Int): AudioTrack {
    val minimumBuffer =
      AudioTrack.getMinBufferSize(
        WearProtocol.REALTIME_AUDIO_SAMPLE_RATE_HZ,
        AudioFormat.CHANNEL_OUT_MONO,
        AudioFormat.ENCODING_PCM_16BIT,
      )
    require(minimumBuffer > 0)
    return AudioTrack
      .Builder()
      .setAudioAttributes(wearSpeechAudioAttributes)
      .setAudioFormat(audioFormat(AudioFormat.CHANNEL_OUT_MONO))
      .setTransferMode(AudioTrack.MODE_STREAM)
      .setBufferSizeInBytes(maxOf(minimumBuffer * 2, frameBytes * 4))
      .build()
      .also { check(it.state == AudioTrack.STATE_INITIALIZED) }
  }

  private fun onPlaybackGainChanged() {
    if (audioFocus.playbackGain != 1f) return
    scope.launch { synchronized(audioLock) { finishDrainedPlaybackLocked() } }
  }

  private fun finishDrainedPlaybackLocked() {
    if (_isPlaying.value && playbackIdleJob == null && audioFocus.playbackGain == 1f) {
      clearOutputLocked(activeAttempt)
    }
  }

  private fun audioFormat(channelMask: Int): AudioFormat =
    AudioFormat
      .Builder()
      .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
      .setSampleRate(WearProtocol.REALTIME_AUDIO_SAMPLE_RATE_HZ)
      .setChannelMask(channelMask)
      .build()

  private fun schedulePlaybackIdle(attempt: ActiveAttempt) {
    playbackIdleJob?.cancel()
    val scheduledPlaybackEndMillis = playbackEndsAtMillis
    val finalFrameDurationMillis = mouthLevelAccumulator.pendingFrameDurationMillis()
    playbackIdleJob =
      scope.launch {
        if (finalFrameDurationMillis > 0L) {
          val finalFrameStartsAtMillis = scheduledPlaybackEndMillis - finalFrameDurationMillis
          // Emit the residual at its cumulative sample position; clear/reset below
          // discards it only when the matching AudioTrack tail is also discarded.
          while (SystemClock.elapsedRealtime() < finalFrameStartsAtMillis) delay(MOUTH_FRAME_MILLIS.toLong())
          synchronized(audioLock) {
            if (isCurrent(attempt) && playbackEndsAtMillis == scheduledPlaybackEndMillis) {
              mouthLevelAccumulator.flush().forEach { level -> mouthTimelineLocked().trySend(level) }
            }
          }
        }
        while (SystemClock.elapsedRealtime() < scheduledPlaybackEndMillis) delay(MOUTH_FRAME_MILLIS.toLong())
        delay(PLAYBACK_DRAIN_GRACE_MILLIS)
        synchronized(audioLock) {
          if (
            isCurrent(attempt) &&
            playbackEndsAtMillis == scheduledPlaybackEndMillis &&
            SystemClock.elapsedRealtime() >= scheduledPlaybackEndMillis
          ) {
            playbackIdleJob = null
            finishDrainedPlaybackLocked()
          }
        }
      }
  }

  private fun clearOutput(attempt: ActiveAttempt) {
    synchronized(audioLock) {
      if (isCurrent(attempt)) clearOutputLocked(attempt)
    }
  }

  private fun clearOutputLocked(attempt: ActiveAttempt?) {
    playbackIdleJob?.cancel()
    playbackIdleJob = null
    playbackEndsAtMillis = 0L
    val activeMouthFrames = mouthFrames
    mouthFrames = null
    activeMouthFrames?.close()
    mouthJob?.cancel()
    mouthJob = null
    mouthLevelAccumulator.reset()
    _mouthLevel.value = 0f
    val track = audioTrack
    audioFocus.setPlaybackTrack(null)
    audioTrack = null
    runCatching { track?.pause() }
    runCatching { track?.flush() }
    runCatching { track?.stop() }
    runCatching { track?.release() }
    _isPlaying.value = false
    audioFocus.abandon()
    if (attempt != null && isCurrent(attempt)) {
      runCatching { startCaptureLocked(attempt) }
        .onFailure { handleChannelFailure(attempt) }
    }
  }

  private fun pauseCaptureLocked() {
    _isCapturing.value = false
    captureJob?.cancel()
    captureJob = null
    val recorder = audioRecord
    audioRecord = null
    runCatching { recorder?.stop() }
    runCatching { recorder?.release() }
  }

  private fun handleChannelFailure(attempt: ActiveAttempt) {
    val failure = if (attempt.interrupted) WearTalkAudioFailure.INTERRUPTED else WearTalkAudioFailure.AUDIO
    if (!closeLocal(attempt, failure)) return
    scope.launch { runCatching { repository.stopRealtimeTalk(attempt.nodeId, attempt.attemptId) } }
  }

  private fun activate(attempt: ActiveAttempt) {
    synchronized(audioLock) {
      check(activeAttempt == null)
      _channelFailure.value = null
      activeAttempt = attempt
    }
  }

  private fun closeLocal(
    expected: ActiveAttempt? = activeAttempt,
    failure: WearTalkAudioFailure? = null,
  ): Boolean =
    synchronized(audioLock) {
      val current = activeAttempt ?: return false
      if (expected != null && current !== expected) return false
      activeAttempt = null
      if (failure != null) _channelFailure.value = failure
      readJob?.cancel()
      readJob = null
      pauseCaptureLocked()
      clearOutputLocked(attempt = null)
      // Keep teardown serialized: a concurrent shutdown must not return and
      // cancel scope while another closeLocal still owns open streams.
      closeChannel(current.resources)
      true
    }

  private fun closeChannel(resources: ChannelResources?) {
    if (resources == null) return
    // Closing streams unblocks the reader; dispatching this into scope loses
    // cleanup when shutdown immediately cancels that scope. The Play services
    // Task owns the channel-close acknowledgment, not our canceled coroutine.
    resources.input.closeQuietly()
    resources.output.closeQuietly()
    runCatching { channelClient.close(resources.channel) }
  }

  private fun isCurrent(attempt: ActiveAttempt): Boolean = activeAttempt === attempt && !attempt.interrupted

  private companion object {
    const val CHANNEL_OPEN_ATTEMPTS = 2
    const val CHANNEL_RETRY_DELAY_MILLIS = 250L
    const val ISO_639_1_LANGUAGE_LENGTH = 2
    const val MOUTH_QUEUE_CAPACITY = 256
    const val PCM_16_BYTES = 2
    const val PLAYBACK_DRAIN_GRACE_MILLIS = 120L
  }
}

internal fun wearRealtimeAudioChannelPath(
  attemptId: String,
  attemptScopedAudio: Boolean,
): String =
  if (attemptScopedAudio) {
    WearProtocol.realtimeAudioChannelPath(attemptId)
  } else {
    // v2026.7.2 shipped the fixed path. Keep it for staggered phone/Watch updates.
    WearProtocol.LEGACY_REALTIME_AUDIO_CHANNEL_PATH
  }

internal class Pcm16MouthLevelAccumulator {
  private val samplesPerFrame = WearProtocol.REALTIME_AUDIO_SAMPLE_RATE_HZ * MOUTH_FRAME_MILLIS / 1_000
  private var squareSum = 0.0
  private var sampleCount = 0

  fun append(pcm: ByteArray): List<Float> {
    require(pcm.size % PCM_BYTES_PER_SAMPLE == 0)
    return buildList {
      for (byteIndex in pcm.indices step PCM_BYTES_PER_SAMPLE) {
        val low = pcm[byteIndex].toInt() and 0xff
        val high = pcm[byteIndex + 1].toInt()
        val sample = ((high shl 8) or low).toShort().toInt()
        val normalized = sample / 32_768.0
        squareSum += normalized * normalized
        sampleCount += 1
        if (sampleCount == samplesPerFrame) add(finishFrame())
      }
    }
  }

  fun flush(): List<Float> = if (sampleCount == 0) emptyList() else listOf(finishFrame())

  fun reset() {
    squareSum = 0.0
    sampleCount = 0
  }

  fun pendingFrameDurationMillis(): Long = ceil(sampleCount * 1_000.0 / WearProtocol.REALTIME_AUDIO_SAMPLE_RATE_HZ).toLong()

  private fun finishFrame(): Float {
    val rms = sqrt(squareSum / sampleCount)
    val gated = ((rms - RMS_NOISE_GATE) / RMS_SPEECH_RANGE).coerceIn(0.0, 1.0)
    reset()
    return sqrt(gated).toFloat()
  }
}

internal const val MOUTH_FRAME_MILLIS = 20
private const val PCM_BYTES_PER_SAMPLE = 2
private const val RMS_NOISE_GATE = 0.015
private const val RMS_SPEECH_RANGE = 0.2

private fun java.io.Closeable?.closeQuietly() {
  runCatching { this?.close() }
}
