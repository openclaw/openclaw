package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.gateway.GatewayLoadedMedia
import ai.openclaw.app.gateway.GatewayMediaKind
import ai.openclaw.app.gateway.GatewayPreparingPlaybackInterceptor
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawTheme
import android.content.Context
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Handler
import android.os.Looper
import android.widget.Toast
import androidx.annotation.OptIn
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.Videocam
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.FileDataSource
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.session.MediaSession
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

internal class ChatMediaPlaybackClaims<T>(
  private val pause: (T) -> Unit,
  private val release: (T) -> Unit,
) {
  var active: T? = null
    private set

  fun claim(value: T) {
    if (active === value) return
    releaseActive()
    active = value
  }

  fun releaseIf(predicate: (T) -> Boolean): Boolean {
    val previous = active?.takeIf(predicate) ?: return false
    active = null
    release(previous)
    return true
  }

  fun pauseIf(predicate: (T) -> Boolean) {
    active?.takeIf(predicate)?.let(pause)
  }

  fun releaseActive() {
    releaseIf { true }
  }
}

@OptIn(UnstableApi::class)
internal fun inlineMediaSessionPlayerCommands(availableCommands: Player.Commands): Player.Commands =
  availableCommands
    .buildUpon()
    .remove(Player.COMMAND_SET_MEDIA_ITEM)
    .remove(Player.COMMAND_CHANGE_MEDIA_ITEMS)
    .remove(Player.COMMAND_STOP)
    .build()

@OptIn(UnstableApi::class)
private object ChatInlineMediaSessionCallback : MediaSession.Callback {
  override fun onConnect(
    session: MediaSession,
    controller: MediaSession.ControllerInfo,
  ): MediaSession.ConnectionResult {
    if (!controller.isTrusted) return MediaSession.ConnectionResult.reject()
    return MediaSession.ConnectionResult
      .AcceptedResultBuilder(session, controller)
      .setAvailablePlayerCommands(inlineMediaSessionPlayerCommands(session.player.availableCommands))
      .build()
  }
}

internal object ChatMediaPlaybackArbiter {
  private data class AudioFocusHandle(
    val manager: AudioManager,
    val request: AudioFocusRequest,
  )

  private class ActivePlayback(
    val player: ExoPlayer,
    val onReleased: () -> Unit,
  ) {
    var audioFocus: AudioFocusHandle? = null
    var mediaSession: MediaSession? = null
  }

  private val mainHandler = Handler(Looper.getMainLooper())
  private val claims = ChatMediaPlaybackClaims<ActivePlayback>(::pauseAndAbandon, ::stopAndRelease)

  private var pending: ActivePlayback? = null
  private var playbackIntentGeneration = 0L
  private var embedStop: (() -> Unit)? = null

  @Synchronized
  fun startEmbed(onStop: () -> Unit) {
    pauseAll()
    embedStop = onStop
  }

  @Synchronized
  fun stopEmbed(onStop: (() -> Unit)? = embedStop) {
    if (onStop == null || embedStop !== onStop) return
    embedStop = null
    onStop()
  }

  @Synchronized
  fun claimPlaybackIntent(preservePlayer: ExoPlayer? = null): Long {
    stopEmbed()
    if (pending?.player !== preservePlayer) releasePending()
    playbackIntentGeneration += 1L
    return playbackIntentGeneration
  }

  @Synchronized
  fun isCurrentIntent(generation: Long): Boolean = playbackIntentGeneration == generation

  @Synchronized
  fun cancelIntent(generation: Long) {
    if (playbackIntentGeneration == generation) playbackIntentGeneration += 1L
  }

  @Synchronized
  fun pauseAll() {
    stopEmbed()
    playbackIntentGeneration += 1L
    releasePending()
    claims.pauseIf { true }
  }

  @Synchronized
  fun registerPending(
    player: ExoPlayer,
    intentGeneration: Long,
    onReleased: () -> Unit,
  ): Boolean {
    if (playbackIntentGeneration != intentGeneration) return false
    pending = ActivePlayback(player = player, onReleased = onReleased)
    return true
  }

  @Synchronized
  fun requestPlayback(
    context: Context,
    player: ExoPlayer,
    intentGeneration: Long,
    onReleased: () -> Unit,
  ): Boolean {
    if (playbackIntentGeneration != intentGeneration) return false
    val playback =
      listOfNotNull(claims.active, pending).firstOrNull { it.player === player }
        ?: ActivePlayback(player = player, onReleased = onReleased)
    if (playback.audioFocus != null) return true

    val audioManager = context.getSystemService(AudioManager::class.java)
    val focusRequest =
      AudioFocusRequest
        .Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
        .setAudioAttributes(
          android.media.AudioAttributes
            .Builder()
            .setUsage(android.media.AudioAttributes.USAGE_MEDIA)
            .setContentType(android.media.AudioAttributes.CONTENT_TYPE_UNKNOWN)
            .build(),
        ).setWillPauseWhenDucked(true)
        .setOnAudioFocusChangeListener { change ->
          if (change < 0) {
            mainHandler.post { pause(player) }
          }
        }.build()
    if (audioManager.requestAudioFocus(focusRequest) != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
      return false
    }
    if (pending === playback) pending = null
    claims.claim(playback)
    playback.audioFocus = AudioFocusHandle(manager = audioManager, request = focusRequest)
    try {
      playback.mediaSession =
        MediaSession
          .Builder(context, player)
          .setCallback(ChatInlineMediaSessionCallback)
          .build()
    } catch (_: Throwable) {
      pauseAndAbandon(playback)
      return false
    }
    return true
  }

  @Synchronized
  fun pause(player: ExoPlayer) = claims.pauseIf { it.player === player }

  @Synchronized
  fun release(player: ExoPlayer): Boolean {
    if (pending?.player !== player) return claims.releaseIf { it.player === player }
    releasePending()
    return true
  }

  private fun releasePending() {
    val previous = pending ?: return
    pending = null
    stopAndRelease(previous)
  }

  private fun pauseAndAbandon(playback: ActivePlayback) {
    playback.player.pause()
    playback.mediaSession?.release()
    playback.mediaSession = null
    playback.audioFocus?.let { focus -> focus.manager.abandonAudioFocusRequest(focus.request) }
    playback.audioFocus = null
  }

  private fun stopAndRelease(playback: ActivePlayback) {
    pauseAndAbandon(playback)
    playback.player.release()
    playback.onReleased()
  }
}

@OptIn(UnstableApi::class)
@Composable
internal fun ChatMediaPlayerCard(
  content: ChatMessageContent,
  kind: GatewayMediaKind,
  playbackBlocked: Boolean,
  loadMedia: suspend (String, GatewayMediaKind, Boolean) -> GatewayLoadedMedia?,
  resolverReady: Boolean = true,
) {
  val context = LocalContext.current
  val lifecycleOwner = LocalLifecycleOwner.current
  val currentPlaybackBlocked by rememberUpdatedState(playbackBlocked)
  val scope = rememberCoroutineScope()
  val poster = if (kind == GatewayMediaKind.Video) rememberChatVideoPoster(content, resolverReady, loadMedia) else null
  var player by remember(content.artifactId, kind) { mutableStateOf<ExoPlayer?>(null) }
  var tempFile by remember(content.artifactId, kind) { mutableStateOf<File?>(null) }
  var loading by remember(content.artifactId, kind) { mutableStateOf(false) }
  var failed by remember(content.artifactId, kind) { mutableStateOf(false) }
  var isPlaying by remember(content.artifactId, kind) { mutableStateOf(false) }
  var expanded by remember(content.artifactId, kind) { mutableStateOf(false) }
  var positionMs by remember(content.artifactId, kind) { mutableLongStateOf(0L) }
  var preparedDurationMs by remember(content.artifactId, kind) { mutableLongStateOf(0L) }
  var playbackIntent by remember(content.artifactId, kind) { mutableLongStateOf(0L) }
  val durationMs = listOf(preparedDurationMs, content.durationMs ?: 0L, poster?.durationMs ?: 0L).firstOrNull { it > 0L } ?: 0L

  fun clearPlayerState(
    released: ExoPlayer,
    releasedFile: File?,
  ) {
    if (player === released) {
      player = null
      loading = false
      isPlaying = false
    }
    if (tempFile === releasedFile) tempFile = null
    releasedFile?.delete()
  }

  fun release(
    released: ExoPlayer,
    releasedFile: File?,
  ) {
    if (ChatMediaPlaybackArbiter.release(released)) return
    released.release()
    clearPlayerState(released, releasedFile)
  }

  fun startPlayback(
    requested: ExoPlayer,
    requestedFile: File?,
    intentGeneration: Long,
  ) {
    if (currentPlaybackBlocked || !lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) return
    val granted =
      ChatMediaPlaybackArbiter.requestPlayback(
        context = context,
        player = requested,
        intentGeneration = intentGeneration,
        onReleased = { clearPlayerState(requested, requestedFile) },
      )
    if (!granted) {
      Toast.makeText(context, nativeString("Couldn’t start playback. Try again."), Toast.LENGTH_SHORT).show()
      return
    }
    if (requested.playbackState == Player.STATE_ENDED) requested.seekToDefaultPosition()
    requested.play()
  }

  fun fail() {
    loading = false
    expanded = false
    failed = true
  }

  fun load(autoplay: Boolean) {
    if (loading) return
    val artifactId = content.artifactId?.trim()?.takeIf(String::isNotEmpty)
    if (artifactId == null) {
      fail()
      return
    }
    val intentGeneration = if (autoplay) ChatMediaPlaybackArbiter.claimPlaybackIntent() else 0L
    if (autoplay) playbackIntent = intentGeneration

    fun superseded() = autoplay && !ChatMediaPlaybackArbiter.isCurrentIntent(intentGeneration)
    loading = true
    failed = false
    scope.launch {
      val loaded =
        try {
          loadMedia(artifactId, kind, content.playback == "transcode")
        } catch (cancelled: CancellationException) {
          throw cancelled
        } catch (_: Throwable) {
          null
        }
      if (superseded()) {
        loading = false
        return@launch
      }
      val prepared = loaded?.let { prepareMediaSource(context = context, loaded = it) }
      if (prepared == null || superseded()) {
        prepared?.tempFile?.delete()
        loading = false
        if (prepared == null) fail()
        return@launch
      }
      val resumeMs = positionMs.takeIf { durationMs <= 0L || it < durationMs } ?: 0L
      val created =
        runCatching { buildMediaPlayer(context = context, source = prepared, startPositionMs = resumeMs) }.getOrElse {
          prepared.tempFile?.delete()
          fail()
          return@launch
        }
      created.addListener(
        object : Player.Listener {
          override fun onIsPlayingChanged(value: Boolean) {
            isPlaying = value
          }

          override fun onPlaybackStateChanged(playbackState: Int) {
            if (playbackState == Player.STATE_READY && loading) {
              loading = false
              created.duration.takeIf { it != C.TIME_UNSET && it > 0L }?.let { preparedDurationMs = it }
              if (autoplay) startPlayback(created, prepared.tempFile, intentGeneration)
            }
            if (playbackState == Player.STATE_ENDED) ChatMediaPlaybackArbiter.pause(created)
          }

          override fun onPlayerError(playbackException: PlaybackException) {
            release(created, prepared.tempFile)
            fail()
          }
        },
      )
      tempFile = prepared.tempFile
      player = created
      if (autoplay && !ChatMediaPlaybackArbiter.registerPending(created, intentGeneration) { clearPlayerState(created, prepared.tempFile) }) {
        release(created, prepared.tempFile)
        return@launch
      }
      created.prepare()
    }
  }

  fun toggle() {
    val current = player
    when {
      isPlaying -> {
        current?.let(ChatMediaPlaybackArbiter::pause)
      }

      playbackBlocked -> {
        Toast.makeText(context, nativeString("Paused for voice playback"), Toast.LENGTH_SHORT).show()
      }

      current != null -> {
        playbackIntent = ChatMediaPlaybackArbiter.claimPlaybackIntent(preservePlayer = current)
        startPlayback(current, tempFile, playbackIntent)
      }

      else -> {
        load(autoplay = true)
      }
    }
  }

  LaunchedEffect(player) {
    val activePlayer = player ?: return@LaunchedEffect
    while (currentCoroutineContext().isActive) {
      if (!loading) positionMs = activePlayer.currentPosition.coerceAtLeast(0L)
      activePlayer.duration.takeIf { it != C.TIME_UNSET && it > 0L }?.let { preparedDurationMs = it }
      delay(if (activePlayer.isPlaying) 250L else 1_000L)
    }
  }
  LaunchedEffect(playbackBlocked) {
    if (playbackBlocked) ChatMediaPlaybackArbiter.pauseAll()
  }
  DisposableEffect(lifecycleOwner, player) {
    val observer =
      LifecycleEventObserver { _, event ->
        if (event == Lifecycle.Event.ON_STOP) ChatMediaPlaybackArbiter.pauseAll()
      }
    lifecycleOwner.lifecycle.addObserver(observer)
    onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
  }
  DisposableEffect(content.artifactId, kind) {
    onDispose {
      ChatMediaPlaybackArbiter.cancelIntent(playbackIntent)
      player?.let { release(it, tempFile) }
      tempFile?.delete()
    }
  }

  if (failed) {
    ChatMediaUnavailable(kind, onRetry = { load(autoplay = false) })
    return
  }
  val controls =
    ChatMediaControlsState(
      kind = kind,
      loadingLabel =
        when {
          !loading -> null
          content.playback == "transcode" -> nativeString("Preparing playback…")
          kind == GatewayMediaKind.Audio -> nativeString("Loading audio")
          else -> nativeString("Loading video")
        },
      isPlaying = isPlaying,
      positionMs = positionMs,
      durationMs = durationMs,
      seekEnabled = durationMs > 0L && !playbackBlocked,
      onToggle = { toggle() },
      onSeek = { target ->
        positionMs = target.coerceIn(0L, durationMs)
        player?.seekTo(positionMs)
      },
    )
  if (kind == GatewayMediaKind.Video) {
    ChatVideoPlayer(
      state = controls,
      title = content.alt?.takeIf(String::isNotBlank) ?: content.fileName?.takeIf(String::isNotBlank) ?: nativeString("Video"),
      player = player,
      poster = poster,
      expanded = expanded,
      onExpandedChange = { expanded = it },
    )
  } else {
    ChatAudioPlayer(controls)
  }
}

@OptIn(UnstableApi::class)
internal suspend fun prepareMediaSource(
  context: Context,
  loaded: GatewayLoadedMedia,
): PreparedMediaSource? {
  return when (loaded) {
    is GatewayLoadedMedia.Buffered -> {
      val file = writeBufferedMediaFile(context = context, bytes = loaded.bytes) ?: return null
      PreparedMediaSource(
        uri = file.toURI().toString(),
        mimeType = loaded.mimeType,
        dataSourceFactory = FileDataSource.Factory(),
        tempFile = file,
      )
    }

    is GatewayLoadedMedia.Streaming -> {
      val client =
        if (loaded.retryPreparingPlayback) {
          loaded.client
            .newBuilder()
            .addInterceptor(GatewayPreparingPlaybackInterceptor())
            .build()
        } else {
          loaded.client
        }
      val httpFactory = OkHttpDataSource.Factory(client).setDefaultRequestProperties(loaded.headers)
      PreparedMediaSource(
        uri = loaded.url,
        mimeType = loaded.mimeType,
        dataSourceFactory = DefaultDataSource.Factory(context, httpFactory),
        tempFile = null,
      )
    }
  }
}

private suspend fun writeBufferedMediaFile(
  context: Context,
  bytes: ByteArray,
): File? {
  var created: File? = null
  return try {
    withContext(Dispatchers.IO) {
      File.createTempFile("chat-media-", ".media", context.cacheDir).also { file ->
        created = file
        file.writeBytes(bytes)
      }
    }
  } catch (error: Throwable) {
    withContext(NonCancellable + Dispatchers.IO) { created?.delete() }
    if (error is CancellationException) throw error
    null
  }
}

@OptIn(UnstableApi::class)
private fun buildMediaPlayer(
  context: Context,
  source: PreparedMediaSource,
  startPositionMs: Long,
): ExoPlayer {
  val player =
    ExoPlayer
      .Builder(context)
      .setMediaSourceFactory(DefaultMediaSourceFactory(source.dataSourceFactory))
      .build()
  player.setAudioAttributes(
    AudioAttributes
      .Builder()
      .setUsage(C.USAGE_MEDIA)
      .setContentType(C.AUDIO_CONTENT_TYPE_UNKNOWN)
      .build(),
    false,
  )
  player.setMediaItem(
    MediaItem
      .Builder()
      .setUri(source.uri)
      .apply { source.mimeType?.let(::setMimeType) }
      .build(),
    startPositionMs,
  )
  return player
}

internal data class PreparedMediaSource(
  val uri: String,
  val mimeType: String?,
  val dataSourceFactory: DataSource.Factory,
  val tempFile: File?,
)

internal fun ChatMessageContent.isVideoAttachment(): Boolean = type == "video" || (type != "file" && mimeType?.startsWith("video/") == true)

internal fun ChatMessageContent.hasPlayableMediaArtifact(): Boolean = !artifactId.isNullOrBlank()

@Composable
internal fun ChatMediaAttachmentLabel(content: ChatMessageContent) {
  val isAudio = content.isAudioAttachment()
  Row(
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    Icon(
      imageVector = if (isAudio) Icons.Default.Mic else Icons.Default.Videocam,
      contentDescription = null,
      modifier = Modifier.size(16.dp),
      tint = ClawTheme.colors.textMuted,
    )
    Text(
      text =
        content.fileName?.takeIf { it.isNotBlank() && !(isAudio && isGeneratedVoiceNoteName(it)) }
          ?: if (isAudio) nativeString("Voice note") else nativeString("Video"),
      style = ClawTheme.type.body,
      color = ClawTheme.colors.text,
      maxLines = 1,
      overflow = TextOverflow.Ellipsis,
      modifier = Modifier.weight(1f),
    )
    content.durationMs?.let { duration ->
      Text(
        text = formatVoiceNoteDuration(duration),
        style = ClawTheme.type.caption,
        color = ClawTheme.colors.textMuted,
      )
    }
  }
}

/** Recorder-generated names (`voice-note-<uuid>.m4a`) carry no meaning; show "Voice note" instead. */
internal fun isGeneratedVoiceNoteName(fileName: String): Boolean = GENERATED_VOICE_NOTE_NAME.matches(fileName.trim())

/** Matches only VoiceNoteRecorderController's `voice-note-<uuid>.m4a`, never a user-named file. */
private val GENERATED_VOICE_NOTE_NAME =
  Regex("^voice-note-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.m4a$", RegexOption.IGNORE_CASE)
