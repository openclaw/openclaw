package ai.openclaw.app.voice

import android.content.Intent
import android.media.AudioFormat
import android.media.AudioManager
import android.media.MediaPlayer
import android.os.Looper
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withTimeout
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowAudioTrack
import org.robolectric.shadows.ShadowMediaPlayer
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicReference

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
@OptIn(ExperimentalCoroutinesApi::class)
class TalkAudioPlayerTest {
  private val context = RuntimeEnvironment.getApplication()

  @Before
  fun setUpPlayback() {
    Dispatchers.setMain(Dispatchers.Unconfined)
    ShadowMediaPlayer.setMediaInfoProvider { ShadowMediaPlayer.MediaInfo(60_000, 0) }
  }

  @After
  fun cleanUpPlayback() {
    speechFiles().forEach(File::delete)
    ShadowMediaPlayer.resetStaticState()
    Dispatchers.resetMain()
  }

  @Test
  fun resolvesPcmPlaybackFromOutputFormat() {
    val mode =
      TalkAudioPlayer.resolvePlaybackMode(
        outputFormat = "pcm_24000",
        mimeType = null,
        fileExtension = null,
      )

    assertEquals(TalkPlaybackMode.Pcm(sampleRate = 24_000), mode)
  }

  @Test
  fun playsRawAudioAsMonoPcmAtTheRequestedSampleRate() =
    runBlocking {
      val codes = byteArrayOf(0, 0x80.toByte(), 0x55, 0xd5.toByte())
      ShadowMediaPlayer.setMediaInfoProvider { error("Raw audio reached the compressed player") }
      val player = TalkAudioPlayer(context)
      val pcmSamples = shortArrayOf(Short.MIN_VALUE, 0xd555.toShort())
      val formats =
        listOf(
          Triple("ulaw_8000", 8_000, shortArrayOf(-32124, 32124, -716, 716)),
          Triple("alaw_8000", 8_000, shortArrayOf(-5504, 5504, -8, 8)),
          Triple("pcm_8000", 8_000, pcmSamples),
          Triple("pcm_32000", 32_000, pcmSamples),
          Triple("pcm_48000", 48_000, pcmSamples),
        )
      for ((outputFormat, sampleRate, expected) in formats) {
        val written = CompletableDeferred<ShortArray>()
        val listener =
          ShadowAudioTrack.OnAudioDataWrittenListener { _, bytes, format ->
            assertEquals(sampleRate, format.sampleRate)
            assertEquals(1, format.channelCount)
            assertEquals(AudioFormat.ENCODING_PCM_16BIT, format.encoding)
            val samples = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
            written.complete(ShortArray(samples.remaining()).also { samples.get(it) })
          }
        ShadowAudioTrack.addAudioDataListener(listener)
        try {
          withTimeout(5_000) {
            player.play(TalkSpeakAudio(codes, outputFormat, null, "." + outputFormat.substringBefore('_')))
            assertArrayEquals(expected, written.await())
          }
        } finally {
          ShadowAudioTrack.removeAudioDataListener(listener)
        }
      }
    }

  @Test
  fun resolvesCompressedPlaybackFromMimeType() {
    val mode =
      TalkAudioPlayer.resolvePlaybackMode(
        outputFormat = null,
        mimeType = "audio/mpeg",
        fileExtension = null,
      )

    assertEquals(TalkPlaybackMode.Compressed(fileExtension = ".mp3"), mode)
  }

  @Test
  fun preservesProvidedExtensionForCompressedPlayback() {
    val mode =
      TalkAudioPlayer.resolvePlaybackMode(
        outputFormat = null,
        mimeType = "audio/webm",
        fileExtension = "webm",
      )

    assertTrue(mode is TalkPlaybackMode.Compressed)
    assertEquals(".webm", (mode as TalkPlaybackMode.Compressed).fileExtension)
  }

  @Test
  fun shortFocusLossPausesPlaybackAndPermanentLossEndsIt() =
    runBlocking {
      val shadow = AtomicReference<ShadowMediaPlayer>()
      ShadowMediaPlayer.setCreateListener { _, created -> shadow.set(created) }
      val paused = MutableStateFlow(false)
      val player = TalkAudioPlayer(context, paused = paused)
      requestSpeechAudioFocus(context, onPaused = { paused.value = it }, onLost = player::stop)
      val focus = shadowOf(context.getSystemService(AudioManager::class.java)).lastAudioFocusRequest.listener
      val playback = launch(Dispatchers.Default) { player.play(syntheticAudio()) }

      suspend fun awaitState(state: ShadowMediaPlayer.State) = withTimeout(5_000) { while (shadow.get()?.state != state) delay(10) }

      awaitState(ShadowMediaPlayer.State.STARTED)
      focus.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
      awaitState(ShadowMediaPlayer.State.PAUSED)
      focus.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
      awaitState(ShadowMediaPlayer.State.STARTED)
      focus.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
      withTimeout(5_000) { playback.join() }

      assertTrue(playback.isCancelled)
      assertEquals(ShadowMediaPlayer.State.END, shadow.get().state)
    }

  @Test
  fun disconnectedHeadphonesEndSpeechUntilFocusIsReleased() {
    var lost = 0
    val release = checkNotNull(requestSpeechAudioFocus(context, onPaused = {}, onLost = { lost += 1 }))

    fun disconnectHeadphones() {
      context.sendBroadcast(Intent(AudioManager.ACTION_AUDIO_BECOMING_NOISY))
      shadowOf(Looper.getMainLooper()).idle()
    }

    disconnectHeadphones()
    release()
    disconnectHeadphones()

    assertEquals(1, lost)
  }

  @Test
  fun cancelledCompressedPlaybackReleasesMediaPlayer() {
    val outcome = cancelCompressedPlayback()

    assertEquals(ShadowMediaPlayer.State.END, outcome.playerState)
  }

  @Test
  fun cancelledCompressedPlaybackDeletesPrivateSpeechFile() {
    val outcome = cancelCompressedPlayback()

    assertEquals(emptyList<String>(), outcome.remainingSpeechFiles)
  }

  @Test
  fun compressedPlaybackSetupFailureReleasesAllocatedMediaPlayer() =
    runBlocking {
      val createdPlayer = AtomicReference<MediaPlayer>()
      val createdShadow = AtomicReference<ShadowMediaPlayer>()
      ShadowMediaPlayer.setCreateListener { player, shadow ->
        createdPlayer.set(player)
        createdShadow.set(shadow)
      }
      ShadowMediaPlayer.setMediaInfoProvider { throw IllegalStateException("synthetic media initialization failed") }

      try {
        val failure = runCatching { TalkAudioPlayer(context).play(syntheticAudio()) }.exceptionOrNull()

        assertEquals("synthetic media initialization failed", failure?.message)
        assertEquals(ShadowMediaPlayer.State.END, checkNotNull(createdShadow.get()).state)
        assertEquals(emptyList<String>(), speechFiles().map(File::getName))
      } finally {
        runCatching { createdPlayer.get()?.release() }
        speechFiles().forEach(File::delete)
      }
    }

  @Test
  fun cancellationBeforeCreatedFileReturnsDeletesPrivateSpeechFile() =
    runBlocking {
      val dispatcher = Executors.newSingleThreadExecutor().asCoroutineDispatcher()
      val blockerScope = CoroutineScope(dispatcher)
      val callerBlocked = CountDownLatch(1)
      val releaseCaller = CountDownLatch(1)
      val player = TalkAudioPlayer(context)
      val playback =
        launch(dispatcher) {
          blockerScope.launch {
            callerBlocked.countDown()
            releaseCaller.await()
          }
          player.play(syntheticAudio())
        }

      try {
        withTimeout(5_000) {
          while (callerBlocked.count > 0 || speechFiles().isEmpty()) {
            delay(10)
          }
        }
        assertEquals(1, speechFiles().size)

        playback.cancel()
        releaseCaller.countDown()
        playback.join()

        assertEquals(emptyList<String>(), speechFiles().map(File::getName))
      } finally {
        releaseCaller.countDown()
        playback.cancelAndJoin()
        blockerScope.cancel()
        dispatcher.close()
        speechFiles().forEach(File::delete)
      }
    }

  private fun cancelCompressedPlayback(): CancelledPlaybackOutcome =
    runBlocking {
      val createdPlayer = AtomicReference<MediaPlayer>()
      val createdShadow = AtomicReference<ShadowMediaPlayer>()
      ShadowMediaPlayer.setCreateListener { player, shadow ->
        createdPlayer.set(player)
        createdShadow.set(shadow)
      }
      val player = TalkAudioPlayer(context)
      val playback = launch(Dispatchers.Default) { player.play(syntheticAudio()) }

      try {
        withTimeout(5_000) {
          while (createdShadow.get()?.state != ShadowMediaPlayer.State.STARTED) {
            delay(10)
          }
        }
        val activeFiles = speechFiles()
        assertEquals(1, activeFiles.size)

        playback.cancelAndJoin()

        CancelledPlaybackOutcome(
          playerState = checkNotNull(createdShadow.get()).state,
          remainingSpeechFiles = speechFiles().map(File::getName),
        )
      } finally {
        playback.cancelAndJoin()
        runCatching { createdPlayer.get()?.release() }
        speechFiles().forEach(File::delete)
      }
    }

  private fun speechFiles(): List<File> {
    val files = context.cacheDir.listFiles().orEmpty()
    return files.filter { it.name.startsWith("talk-audio-") }
  }

  private fun syntheticAudio(): TalkSpeakAudio =
    TalkSpeakAudio(
      bytes = byteArrayOf(1, 2, 3),
      outputFormat = null,
      mimeType = "audio/mpeg",
      fileExtension = null,
    )

  private data class CancelledPlaybackOutcome(
    val playerState: ShadowMediaPlayer.State,
    val remainingSpeechFiles: List<String>,
  )
}
