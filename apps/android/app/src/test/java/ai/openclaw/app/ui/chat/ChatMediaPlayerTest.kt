package ai.openclaw.app.ui.chat

import ai.openclaw.app.GatewayWireTestServer
import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.gateway.DeviceAuthStore
import ai.openclaw.app.gateway.GatewayClientInfo
import ai.openclaw.app.gateway.GatewayConnectOptions
import ai.openclaw.app.gateway.GatewayLoadedMedia
import ai.openclaw.app.gateway.GatewayMediaKind
import ai.openclaw.app.gateway.GatewaySession
import ai.openclaw.app.gateway.testDeviceIdentityStore
import ai.openclaw.app.ui.design.ClawDesignTheme
import ai.openclaw.app.ui.design.ClawTheme
import android.content.Context
import android.graphics.Bitmap
import android.media.AudioTrack
import androidx.annotation.OptIn
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.unit.dp
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.session.MediaSession
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.Dispatcher
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.RecordedRequest
import okio.Buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.android.util.concurrent.PausedExecutorService
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.shadows.ShadowAudioTrack
import org.robolectric.shadows.ShadowToast
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

@RunWith(RobolectricTestRunner::class)
class ChatMediaPlayerTest {
  private class FakePlayer {
    var released = false

    fun release() {
      released = true
    }
  }

  @get:Rule
  val composeRule =
    createComposeRule(
      effectContext =
        object : MotionDurationScale {
          override val scaleFactor = 0f
        },
    )

  @Test
  @Config(sdk = [34], qualifiers = "en-rUS-w360dp-h800dp-mdpi")
  @GraphicsMode(GraphicsMode.Mode.NATIVE)
  fun preparingVideoCanBePlayedAgainAfterAnotherCardClaimsPlayback() {
    val requestEnqueued = CountDownLatch(1)
    // Hold the real Media3 HTTP request before READY without a server, sleeps, or player mocks.
    val network =
      object : PausedExecutorService() {
        override fun execute(command: Runnable) {
          super.execute(command)
          requestEnqueued.countDown()
        }
      }
    val client = OkHttpClient.Builder().dispatcher(Dispatcher(network)).build()
    val requests = mutableListOf<Triple<String, GatewayMediaKind, Boolean>>()
    val blocked = mutableStateOf(false)
    val visible = mutableStateOf(true)
    val video =
      ChatMessageContent(
        type = "video",
        artifactId = "preparing-video",
        mimeType = "video/mp4",
        fileName = "Trail camera.mp4",
        playback = "transcode",
      )
    val audio = ChatMessageContent(type = "audio", artifactId = "other-audio", fileName = "Field notes.m4a")
    try {
      composeRule.setContent {
        ClawDesignTheme {
          Box(Modifier.fillMaxSize().background(ClawTheme.colors.canvas).padding(16.dp)) {
            if (visible.value) {
              ChatBubble(
                messageId = "media-handoff",
                entryId = null,
                role = "assistant",
                live = false,
                content = listOf(video, audio),
                timestampMs = null,
                onReplyMessage = {},
                sessionActionsEnabled = false,
                onRewindMessage = {},
                onForkMessage = {},
                speechState = null,
                onToggleListen = { _, _ -> },
                inlineMediaPlaybackBlocked = blocked.value,
                inlineWidgetResolverReady = false,
                resolveInlineWidgetResource = { _, _ -> null },
                loadImageArtifact = { null },
                loadMediaArtifact = { id, kind, rendition ->
                  requests.add(Triple(id, kind, rendition))
                  if (id == audio.artifactId) awaitCancellation()
                  GatewayLoadedMedia.Streaming(
                    url = "https://media.invalid/video.mp4?playback=1",
                    headers = emptyMap(),
                    client = client,
                    mimeType = "video/mp4",
                    retryPreparingPlayback = true,
                  )
                },
              )
            }
          }
        }
      }
      composeRule.onNodeWithContentDescription("Play video").performClick()
      composeRule.onNodeWithContentDescription("Preparing playback…").assertIsDisplayed()
      assertTrue("Media3 must be preparing the first card, not awaiting its artifact", requestEnqueued.await(5, TimeUnit.SECONDS))

      composeRule.onNodeWithContentDescription("Play audio").assertIsEnabled().performClick()
      System.getenv("OPENCLAW_MEDIA_PROOF_DIR")?.let { directory ->
        val file = File(directory, "playback-handoff.png")
        checkNotNull(file.parentFile).mkdirs()
        file.outputStream().use { output ->
          assertTrue(
            composeRule
              .onRoot()
              .captureToImage()
              .asAndroidBitmap()
              .compress(Bitmap.CompressFormat.PNG, 100, output),
          )
        }
      }
      composeRule.onNodeWithContentDescription("Preparing playback…").assertDoesNotExist()
      composeRule.onNodeWithContentDescription("Play video").assertIsDisplayed().assertIsEnabled()

      composeRule.runOnIdle { blocked.value = true }
      composeRule.onNodeWithContentDescription("Play video").performClick()
      composeRule.runOnIdle { assertEquals("Paused for voice playback", ShadowToast.getTextOfLatestToast()) }
      composeRule.runOnIdle { blocked.value = false }
      composeRule.onNodeWithContentDescription("Play video").assertIsEnabled().performClick()
      composeRule.onNodeWithContentDescription("Preparing playback…").assertIsDisplayed()
      composeRule.runOnIdle {
        assertEquals(
          listOf(
            Triple("preparing-video", GatewayMediaKind.Video, true),
            Triple("other-audio", GatewayMediaKind.Audio, false),
            Triple("preparing-video", GatewayMediaKind.Video, true),
          ),
          requests,
        )
      }
    } finally {
      // Release the actual player and cancel pending artifact work before discarding HTTP tasks.
      composeRule.runOnIdle { visible.value = false }
      composeRule.waitForIdle()
      client.dispatcher.cancelAll()
      network.shutdownNow()
    }
  }

  @Test
  @Config(
    sdk = [34],
    qualifiers = "en-rUS-w360dp-h800dp-mdpi",
    shadows = [ChatMediaHeldAudioTrack::class],
  )
  @GraphicsMode(GraphicsMode.Mode.NATIVE)
  fun bufferedAudioDownloadsOnceAndPlaysFromLocalBytes() {
    val context = RuntimeEnvironment.getApplication()
    val audioPath = "/api/chat/media/outgoing/main/buffered-audio/full?mediaTicket=playback-proof"
    val requests = CopyOnWriteArrayList<RecordedRequest>()
    val wav = syntheticPcmWav()
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    val connected = CompletableDeferred<Unit>()
    val prefs = SecurePrefs(context, securePrefsOverride = context.getSharedPreferences("buffered-media-proof", Context.MODE_PRIVATE))
    val session =
      GatewaySession(
        scope = scope,
        identityStore = testDeviceIdentityStore(context),
        deviceAuthStore = DeviceAuthStore(prefs),
        onConnected = { connected.complete(Unit) },
        onDisconnected = {},
        onEvent = { _, _ -> },
      )
    val playedBytes = AtomicInteger()
    val listener = ShadowAudioTrack.OnAudioDataWrittenListener { _, bytes, _ -> playedBytes.addAndGet(bytes.size) }
    val visible = mutableStateOf(true)
    val gateway =
      GatewayWireTestServer(
        httpResponse = { request ->
          requests += request
          if (request.path == audioPath) {
            MockResponse().setHeader("Content-Type", "audio/wav").setBody(Buffer().write(wav))
          } else {
            MockResponse().setResponseCode(404)
          }
        },
        prepareResponse = { request ->
          suspend {
            when (request.method) {
              "connect" -> request.reply("""{"type":"hello-ok","protocol":3,"server":{"host":"buffered-media","version":"test"},"features":{"methods":["artifacts.download","health"],"events":[]},"auth":{"role":"operator","scopes":["operator.read"]}}""")
              "artifacts.download" -> request.reply("""{"artifact":{"id":"buffered-audio","type":"audio","mimeType":"audio/wav"},"url":"$audioPath"}""")
              else -> request.reply("{}")
            }
          }
        },
      )
    try {
      ShadowAudioTrack.addAudioDataListener(listener)
      session.connect(
        endpoint = gateway.endpoint,
        token = "buffered-media-test-token",
        bootstrapToken = null,
        password = null,
        options =
          GatewayConnectOptions(
            role = "operator",
            scopes = listOf("operator.read"),
            caps = emptyList(),
            commands = emptyList(),
            permissions = emptyMap(),
            client = GatewayClientInfo("openclaw-android-test", "Android Test", "test", "android", "ui", "buffered-media-test", "android", "test"),
          ),
        tls = null,
      )
      runBlocking { withTimeout(5_000) { connected.await() } }
      composeRule.setContent {
        ClawDesignTheme {
          if (visible.value) {
            ChatMediaPlayerCard(
              content = ChatMessageContent(type = "audio", artifactId = "buffered-audio", fileName = "Tone.wav", mimeType = "audio/wav"),
              kind = GatewayMediaKind.Audio,
              playbackBlocked = false,
              loadMedia = { id, kind, rendition -> session.loadMediaArtifact(gateway.endpoint.stableId, "agent:main:main", "main", id, kind, rendition) },
            )
          }
        }
      }
      composeRule.onNodeWithContentDescription("Play audio").performClick()
      composeRule.waitUntil(10_000) {
        composeRule.onAllNodesWithContentDescription("Pause audio").fetchSemanticsNodes().isNotEmpty() &&
          playedBytes.get() > 0
      }
      composeRule.onNodeWithContentDescription("Pause audio").assertIsDisplayed()
      composeRule.onNodeWithText("Audio unavailable").assertDoesNotExist()
      assertEquals(1, requests.size)
      assertEquals(audioPath, requests.single().path)
      assertEquals("audio/*", requests.single().getHeader("Accept"))
      composeRule.runOnIdle { visible.value = false }
      composeRule.waitForIdle()
      assertEquals(1, requests.size)
    } finally {
      try {
        composeRule.runOnIdle { visible.value = false }
        composeRule.waitForIdle()
      } finally {
        ShadowAudioTrack.removeAudioDataListener(listener)
        try {
          runBlocking { session.disconnectAndJoin() }
        } finally {
          scope.cancel()
          runBlocking { gateway.close() }
        }
      }
    }
  }

  @Test
  @OptIn(UnstableApi::class)
  @Config(
    sdk = [34],
    qualifiers = "en-rUS-w360dp-h800dp-mdpi",
    shadows = [ChatMediaHeldAudioTrack::class],
  )
  @GraphicsMode(GraphicsMode.Mode.NATIVE)
  fun mediaSessionFollowsPlaybackOwnershipAcrossFailurePauseAndReplacement() {
    val context = RuntimeEnvironment.getApplication()
    val firstVisible = mutableStateOf(true)
    val secondVisible = mutableStateOf(true)
    val loads = mutableListOf<String>()
    val wav = syntheticPcmWav()
    val probePlayer = composeRule.runOnUiThread { ExoPlayer.Builder(context).build() }
    var blockingSession: MediaSession? = null

    fun control(
      tag: String,
      label: String,
    ) = hasContentDescription(label) and hasAnyAncestor(hasTestTag(tag))

    fun waitForPlayback(tag: String) {
      composeRule.waitUntil(10_000) {
        composeRule.onAllNodes(control(tag, "Pause audio")).fetchSemanticsNodes().isNotEmpty()
      }
      composeRule.onNode(control(tag, "Pause audio")).assertIsDisplayed()
    }

    fun assertSessionOccupied() {
      composeRule.runOnIdle {
        val error =
          assertThrows(IllegalStateException::class.java) {
            MediaSession.Builder(context, probePlayer).build().release()
          }
        assertTrue(error.message.orEmpty().startsWith("Session ID must be unique."))
      }
    }

    fun assertSessionAvailable() {
      composeRule.runOnIdle { MediaSession.Builder(context, probePlayer).build().release() }
    }

    val loadMedia: suspend (String, GatewayMediaKind, Boolean) -> GatewayLoadedMedia? = { id, _, _ ->
      loads += id
      if (id == "broken") null else GatewayLoadedMedia.Buffered(bytes = wav, mimeType = "audio/wav")
    }
    try {
      blockingSession = composeRule.runOnIdle { MediaSession.Builder(context, probePlayer).build() }
      composeRule.setContent {
        ClawDesignTheme {
          Column {
            if (firstVisible.value) {
              Box(Modifier.testTag("first-player")) {
                ChatMediaPlayerCard(
                  content = ChatMessageContent(type = "audio", artifactId = "first", fileName = "First.wav"),
                  kind = GatewayMediaKind.Audio,
                  playbackBlocked = false,
                  loadMedia = loadMedia,
                )
              }
            }
            ChatMediaPlayerCard(
              content = ChatMessageContent(type = "video", artifactId = "broken", fileName = "Broken.mp4"),
              kind = GatewayMediaKind.Video,
              playbackBlocked = false,
              loadMedia = loadMedia,
              resolverReady = false,
            )
            if (secondVisible.value) {
              Box(Modifier.testTag("second-player")) {
                ChatMediaPlayerCard(
                  content = ChatMessageContent(type = "audio", artifactId = "second", fileName = "Second.wav"),
                  kind = GatewayMediaKind.Audio,
                  playbackBlocked = false,
                  loadMedia = loadMedia,
                )
              }
            }
          }
        }
      }
      composeRule.onNode(control("first-player", "Play audio")).performClick()
      composeRule.waitUntil(10_000) {
        composeRule.waitForIdle()
        ShadowToast.getTextOfLatestToast() == "Couldn’t start playback. Try again."
      }
      assertSessionOccupied()
      composeRule.runOnIdle {
        blockingSession?.release()
        blockingSession = null
      }
      assertSessionAvailable()

      composeRule.onNode(control("first-player", "Play audio")).performClick()
      waitForPlayback("first-player")
      assertSessionOccupied()
      composeRule.onNode(control("first-player", "Pause audio")).performClick()
      assertSessionAvailable()
      composeRule.onNode(control("first-player", "Play audio")).performClick()
      waitForPlayback("first-player")
      assertSessionOccupied()

      val firstPosition = composeRule.onNode(control("first-player", "Audio position"))
      firstPosition.performSemanticsAction(SemanticsActions.SetProgress) { it(500f) }
      composeRule.onNodeWithContentDescription("Play video").performClick()
      composeRule.onNodeWithText("Video unavailable").assertIsDisplayed()
      composeRule.onNode(control("first-player", "Pause audio")).assertIsDisplayed()
      composeRule.onNodeWithText("Retry").performClick()
      composeRule.onNode(control("first-player", "Pause audio")).assertIsDisplayed()

      composeRule.onNode(control("second-player", "Play audio")).performClick()
      waitForPlayback("second-player")
      composeRule.onNode(control("first-player", "Play audio")).assertIsDisplayed()
      val resumeAt = firstPosition.fetchSemanticsNode().config[SemanticsProperties.ProgressBarRangeInfo]
      assertEquals(0f..1_000f, resumeAt.range)
      assertTrue("Another player must not send this one back to the start", resumeAt.current >= 500f)
      assertSessionOccupied()
      composeRule.runOnIdle { firstVisible.value = false }
      composeRule.onNode(control("second-player", "Pause audio")).assertIsDisplayed()
      assertSessionOccupied()
      composeRule.runOnIdle { secondVisible.value = false }
      assertSessionAvailable()
      composeRule.runOnIdle { assertEquals(listOf("first", "broken", "broken", "second"), loads) }
    } finally {
      try {
        composeRule.runOnUiThread {
          firstVisible.value = false
          secondVisible.value = false
        }
        composeRule.waitForIdle()
      } finally {
        composeRule.runOnUiThread {
          blockingSession?.release()
          probePlayer.release()
        }
      }
    }
  }

  @Test
  fun claimHandoffReleasesPreviousPlaybackInstance() {
    val first = FakePlayer()
    val second = FakePlayer()
    val claims = ChatMediaPlaybackClaims<FakePlayer>(pause = {}, release = FakePlayer::release)

    claims.claim(first)
    claims.claim(second)

    assertTrue(first.released)
    assertFalse(second.released)
    assertSame(second, claims.active)
  }

  @Test
  fun pauseThenReclaimRetainsPlaybackInstance() {
    val player = FakePlayer()
    val claims = ChatMediaPlaybackClaims<FakePlayer>(pause = {}, release = FakePlayer::release)

    claims.claim(player)
    claims.pauseIf { it === player }
    claims.claim(player)

    assertFalse(player.released)
    assertSame(player, claims.active)
  }

  @Test
  fun mediaSessionControllersCannotReplaceInlineMediaItem() {
    val commands =
      inlineMediaSessionPlayerCommands(
        Player.Commands
          .Builder()
          .addAllCommands()
          .build(),
      )

    assertTrue(commands.contains(Player.COMMAND_PLAY_PAUSE))
    assertTrue(commands.contains(Player.COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM))
    assertFalse(commands.contains(Player.COMMAND_SET_MEDIA_ITEM))
    assertFalse(commands.contains(Player.COMMAND_CHANGE_MEDIA_ITEMS))
    assertFalse(commands.contains(Player.COMMAND_STOP))
  }

  @Test
  fun legacyMediaPartsRenderLabelsWithoutPlayControlsOrClaims() {
    val audio =
      ChatMessageContent(
        type = "audio",
        mimeType = "audio/mpeg",
        fileName = "legacy.mp3",
        durationMs = 4_000,
      )
    val video =
      ChatMessageContent(
        type = "video",
        mimeType = "video/mp4",
        fileName = "legacy.mp4",
        durationMs = 9_000,
      )
    var loadCount = 0

    composeRule.setContent {
      ChatBubble(
        messageId = "legacy-media",
        entryId = null,
        role = "assistant",
        live = false,
        content = listOf(audio, video),
        timestampMs = null,
        onReplyMessage = {},
        sessionActionsEnabled = false,
        onRewindMessage = {},
        onForkMessage = {},
        speechState = null,
        onToggleListen = { _, _ -> },
        inlineMediaPlaybackBlocked = false,
        inlineWidgetResolverReady = false,
        resolveInlineWidgetResource = { _, _ -> null },
        loadImageArtifact = { null },
        loadMediaArtifact = { _, _, _ ->
          loadCount += 1
          null
        },
      )
    }

    composeRule.onNodeWithText("legacy.mp3").assertIsDisplayed()
    composeRule.onNodeWithText("legacy.mp4").assertIsDisplayed()
    composeRule.onNodeWithText("0:04").assertIsDisplayed()
    composeRule.onNodeWithText("0:09").assertIsDisplayed()
    composeRule.onAllNodesWithContentDescription("Play audio").assertCountEquals(0)
    composeRule.onAllNodesWithContentDescription("Play video").assertCountEquals(0)
    composeRule.runOnIdle {
      assertEquals(0, loadCount)
      assertFalse(audio.hasPlayableMediaArtifact())
      assertFalse(video.hasPlayableMediaArtifact())
    }
  }
}

private fun syntheticPcmWav(): ByteArray {
  val samples = ByteArray(16_000) { index -> if (index % 2 == 0) 0x20 else 0x03 }
  return ByteBuffer
    .allocate(44 + samples.size)
    .order(ByteOrder.LITTLE_ENDIAN)
    .put("RIFF".toByteArray(Charsets.US_ASCII))
    .putInt(36 + samples.size)
    .put("WAVEfmt ".toByteArray(Charsets.US_ASCII))
    .putInt(16)
    .putShort(1)
    .putShort(1)
    .putInt(8_000)
    .putInt(16_000)
    .putShort(2)
    .putShort(16)
    .put("data".toByteArray(Charsets.US_ASCII))
    .putInt(samples.size)
    .put(samples)
    .array()
}

@Implements(AudioTrack::class)
class ChatMediaHeldAudioTrack : ShadowAudioTrack() {
  @Implementation
  override fun getPlaybackHeadPosition(): Int = 0
}
